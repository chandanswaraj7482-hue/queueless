import { Router } from 'express';
import crypto from 'crypto';
import { prisma } from '../prisma';
import { broadcastQueueUpdate } from '../socket';
import { dodoBaseUrl, dodoApiKey } from '../config';
import {
  signSession,
  requireStaff,
  requireFounder,
  findStaff,
  isFounder,
  denyAuth,
  sanitizeClinic,
  sanitizeDoctor,
  mergeClinicSettings,
  hashSecret,
  isHashedSecret,
  verifySecret,
} from '../auth';
import { verifyFirebaseIdToken } from '../firebaseAuth';

// Paths under /clinics that are NOT clinic ids (guards PUT /:clinicId from shadowing them).
// ---------------------------------------------------------------------------
// Staff credentials: stored only as scrypt hashes. Old plaintext values still log in once and are
// upgraded to a hash on that login. Weak factory defaults are flagged so the admin changes them.
// ---------------------------------------------------------------------------
const WEAK_DEFAULTS = new Set(['admin123', 'reception123', '1234', 'doctor123', '2026', '0000', 'password']);
const secretOk = (plain: unknown, stored?: string | null): boolean =>
  typeof plain === 'string' && plain.length > 0 && !!stored && verifySecret(plain, stored);
const toStoredSecret = (plain: string) => hashSecret(String(plain).trim());
const randomPassword = () => crypto.randomBytes(9).toString('base64url'); // 12 chars
const randomPin = () => String(crypto.randomInt(1000, 10000)); // 4 digits

async function upgradeClinicSecret(clinicId: string, field: 'adminPassword' | 'receptionPassword', plain: string, stored?: string | null) {
  if (!stored || isHashedSecret(stored)) return;
  try {
    await prisma.clinic.update({ where: { id: clinicId }, data: { [field]: toStoredSecret(plain) } });
  } catch (e) {
    console.warn('[clinic.ts] secret upgrade failed', e);
  }
}
async function upgradeDoctorSecret(doctorId: string, field: 'pin' | 'password', plain: string, stored?: string | null) {
  if (!stored || isHashedSecret(stored)) return;
  try {
    await prisma.doctor.update({ where: { id: doctorId }, data: { [field]: toStoredSecret(plain) } });
  } catch (e) {
    console.warn('[clinic.ts] secret upgrade failed', e);
  }
}

/** Checks a clinic login and upgrades plaintext secrets. Returns which credential matched. */
async function checkClinicLogin(clinic: any, role: string, password: string, doctorId?: string) {
  if (role === 'RECEPTION') {
    if (secretOk(password, clinic.receptionPassword)) {
      await upgradeClinicSecret(clinic.id, 'receptionPassword', password, clinic.receptionPassword);
      return { ok: true as const };
    }
  } else if (role === 'DOCTOR') {
    const doctors: any[] = (clinic.doctors || []).filter((d: any) => !doctorId || d.id === doctorId);
    for (const d of doctors) {
      if (secretOk(password, d.pin)) {
        await upgradeDoctorSecret(d.id, 'pin', password, d.pin);
        return { ok: true as const, doctorId: d.id as string };
      }
      if (secretOk(password, d.password)) {
        await upgradeDoctorSecret(d.id, 'password', password, d.password);
        return { ok: true as const, doctorId: d.id as string };
      }
    }
  }
  // The hospital admin password opens every role of that hospital.
  if (secretOk(password, clinic.adminPassword)) {
    await upgradeClinicSecret(clinic.id, 'adminPassword', password, clinic.adminPassword);
    return { ok: true as const, doctorId: role === 'DOCTOR' ? (doctorId || clinic.doctors?.[0]?.id) : undefined };
  }
  return { ok: false as const };
}

// ---------------------------------------------------------------------------
// SaaS checkout verification. /payments/saas/dodo-create-order logs SAAS_CHECKOUT_CREATED with the
// orderRef; the signed Dodo webhook logs SAAS_CHECKOUT_PAID. Subscribe accepts either that webhook
// record or a live lookup of the Dodo payment / subscription whose metadata carries the same orderRef.
// ---------------------------------------------------------------------------
// Same host the checkout was created on (live in production unless DODO_ENVIRONMENT says test).
const dodoApiBase = () => dodoBaseUrl();
async function verifySaasCheckout(
  paymentRef: unknown,
  dodoPaymentId: unknown,
  dodoSubscriptionId: unknown
): Promise<{ ok: true; orderRef: string; providerId?: string } | { ok: false; error: string }> {
  const orderRef = typeof paymentRef === 'string' ? paymentRef.trim() : '';
  if (!/^DODO_SAAS_[A-Za-z0-9_]{6,60}$/.test(orderRef)) {
    return { ok: false, error: 'Payment not completed. Please finish checkout to activate your workspace.' };
  }
  const created = await prisma.auditLog.findFirst({ where: { action: 'SAAS_CHECKOUT_CREATED', entityId: orderRef } });
  if (!created) return { ok: false, error: 'Unknown checkout. Please start the payment again.' };
  const used = await prisma.auditLog.findFirst({ where: { action: 'SAAS_CHECKOUT_CONSUMED', entityId: orderRef } });
  if (used) return { ok: false, error: 'This payment has already been used to create a workspace.' };

  const paidLog = await prisma.auditLog.findFirst({ where: { action: 'SAAS_CHECKOUT_PAID', entityId: orderRef } });
  if (paidLog) {
    let providerId: string | undefined;
    try {
      providerId = JSON.parse(paidLog.metadata || '{}').providerId;
    } catch {}
    return { ok: true, orderRef, providerId };
  }

  // Webhook may arrive a few seconds after the redirect: ask Dodo directly.
  const apiKey = dodoApiKey();
  const subId = typeof dodoSubscriptionId === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(dodoSubscriptionId) ? dodoSubscriptionId : '';
  const payId = typeof dodoPaymentId === 'string' && /^[A-Za-z0-9_-]{6,80}$/.test(dodoPaymentId) ? dodoPaymentId : '';
  if (apiKey && (subId || payId)) {
    try {
      const url = subId ? `${dodoApiBase()}/subscriptions/${subId}` : `${dodoApiBase()}/payments/${payId}`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
      const d: any = await r.json().catch(() => ({}));
      const status = String(d?.status || '').toLowerCase();
      const okStatus = subId ? ['active'].includes(status) : ['succeeded'].includes(status);
      if (r.ok && okStatus && d?.metadata?.orderRef === orderRef) {
        return { ok: true, orderRef, providerId: subId || payId };
      }
    } catch (e) {
      console.warn('[clinic.ts] Dodo verification failed', e);
    }
  }
  return { ok: false, error: 'We could not confirm your payment yet. Please wait a few seconds and try again.' };
}

const RESERVED_SEGMENTS = new Set(['offer-bar', 'site-links', 'coupons', 'login', 'subscribe', 'public', 'auth', 'google-login', 'founder-login', 'sales-inquiry']);
const skipReserved = (req: any, _res: any, next: any) => (RESERVED_SEGMENTS.has(req.params.clinicId) ? next('route') : next());

export const clinicRouter = Router();

// 1. List clinics
clinicRouter.get('/', requireFounder, async (req, res) => {
  try {
    const clinics = await prisma.clinic.findMany({
      include: {
        doctors: true,
        services: true,
      },
    });
    res.json({ success: true, data: clinics });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1b. Onboard New Hospital / Clinic (Queueless Master Admin)
clinicRouter.post('/', requireFounder, async (req, res) => {
  try {
    const {
      name,
      slug,
      address,
      contactPhone,
      openingHours,
      adminPassword,
      receptionPassword,
      initialDoctorName,
      initialDoctorSpecialty,
      initialDoctorRoom,
    } = req.body;

    if (!name || !slug) {
      return res.status(400).json({ success: false, error: 'Hospital name and unique slug are required' });
    }

    const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-');

    const existing = await prisma.clinic.findUnique({
      where: { slug: cleanSlug },
    });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `Hospital with slug "${cleanSlug}" already exists. Please choose a different slug.`,
      });
    }

    let tenant = await prisma.tenant.findFirst();
    if (!tenant) {
      tenant = await prisma.tenant.create({
        data: { name: 'Queueless Platform Network', slug: 'queueless-platform' },
      });
    }

    // Never fall back to a shared default password: use what the founder typed or generate one.
    const initialAdmin = adminPassword?.trim()?.length >= 8 ? adminPassword.trim() : randomPassword();
    const initialReception = receptionPassword?.trim()?.length >= 6 ? receptionPassword.trim() : randomPassword();
    const initialPin = randomPin();

    const clinic = await prisma.clinic.create({
      data: {
        tenantId: tenant.id,
        name: name.trim(),
        slug: cleanSlug,
        address: address?.trim() || 'Central Health Campus',
        contactPhone: contactPhone?.trim() || null,
        openingHours: openingHours?.trim() || '09:00 - 20:00',
        adminPassword: toStoredSecret(initialAdmin),
        receptionPassword: toStoredSecret(initialReception),
        services: {
          create: [
            { name: 'General Consultation', fee: 500, durationMinutes: 15 },
            { name: 'Specialist Consultation', fee: 800, durationMinutes: 20 },
            { name: 'Follow-up Consultation', fee: 250, durationMinutes: 10 },
          ],
        },
        doctors: {
          create: [
            {
              displayName: initialDoctorName?.trim() || 'Dr. Specialist',
              specialty: initialDoctorSpecialty?.trim() || 'General Medicine',
              roomNumber: initialDoctorRoom?.trim() || 'Cabin 1',
              active: true,
              pin: toStoredSecret(initialPin),
              password: toStoredSecret(initialPin),
            },
          ],
        },
      },
      include: {
        doctors: true,
        services: true,
      },
    });

    res.status(201).json({
      success: true,
      message: `Hospital "${clinic.name}" onboarded to Queueless Platform!`,
      data: sanitizeClinic(clinic),
      // Shown once so the founder can hand them over; only hashes are stored.
      initialLogins: { adminLogin: initialAdmin, receptionLogin: initialReception, doctorPin: initialPin },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1c. Commercial Self-Serve Subscription & Instant Hospital Provisioning
clinicRouter.post('/subscribe', async (req, res) => {
  try {
    const {
      hospitalName,
      slug,
      address,
      city,
      phone,
      adminEmail,
      adminPassword,
      receptionPassword,
      doctorPin,
      doctorPassword,
      planId,
      planName,
      billingCycle,
      currency,
      hardwareAddon,
      totalAmount,
      couponCode,
      paymentMethod,
      initialDoctorName,
      initialDoctorSpecialty,
      initialDoctorRoom,
      paymentRef,
      dodoPaymentId,
      dodoSubscriptionId,
    } = req.body;

    if (!hospitalName || !slug) {
      return res.status(400).json({ success: false, error: 'Hospital Name and URL slug are required' });
    }
    if (typeof adminPassword !== 'string' || adminPassword.trim().length < 8) {
      return res.status(400).json({ success: false, error: 'Admin password must be at least 8 characters.' });
    }
    const subReception = typeof receptionPassword === 'string' && receptionPassword.trim().length >= 4 ? receptionPassword.trim() : randomPin();
    const subPin = typeof doctorPin === 'string' && /^\d{4,8}$/.test(doctorPin.trim()) ? doctorPin.trim() : randomPin();

    // A workspace is only created after the payment provider confirms the checkout.
    const paid = await verifySaasCheckout(paymentRef, dodoPaymentId, dodoSubscriptionId);
    if ('error' in paid) {
      return res.status(402).json({ success: false, error: paid.error });
    }

    const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-');

    const existing = await prisma.clinic.findUnique({
      where: { slug: cleanSlug },
    });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `Hospital URL slug "${cleanSlug}" is already taken. Please choose another slug.`,
      });
    }

    let tenant = await prisma.tenant.findFirst();
    if (!tenant) {
      tenant = await prisma.tenant.create({
        data: { name: 'Queueless Platform Network', slug: 'queueless-platform' },
      });
    }

    const fullAddress = city
      ? `${address?.trim() || 'Central Health Campus'}, ${city.trim()}`
      : (address?.trim() || 'Central Health Campus');

    const normalizedPlanId = (planId || 'GROWTH_OPD').toUpperCase();
    const cycleDays = billingCycle === 'ANNUAL' ? 365 : 30;
    const initialTokens = normalizedPlanId === 'STARTER' ? 1500 : normalizedPlanId === 'ENTERPRISE' ? 50000 : 10000;
    const doctorsLimit = normalizedPlanId === 'STARTER' ? 3 : normalizedPlanId === 'ENTERPRISE' ? 999 : 12;

    let finalTotalAmount = Number(totalAmount) || 0;
    let appliedCouponInfo: { code: string; discountAmount: number } | null = null;
    if (couponCode && typeof couponCode === 'string') {
      const coupons = await getPlatformCoupons();
      const cleanCode = couponCode.trim().toUpperCase();
      const idx = coupons.findIndex((c: any) => c.code === cleanCode);
      if (idx !== -1) {
        const c = coupons[idx];
        const notExpired = !c.expiresAt || new Date(c.expiresAt) > new Date();
        const underLimit = !c.maxUses || (c.usedCount || 0) < Number(c.maxUses);
        if (c.active && notExpired && underLimit) {
          const disc = c.discountType === 'PERCENT'
            ? Math.round((finalTotalAmount * Number(c.discountValue)) / 100)
            : Math.min(finalTotalAmount, Number(c.discountValue));
          finalTotalAmount = Math.max(0, finalTotalAmount - disc);
          appliedCouponInfo = { code: cleanCode, discountAmount: disc };
          coupons[idx].usedCount = (c.usedCount || 0) + 1;
          await savePlatformCoupons(coupons);
        }
      }
    }

    const subscriptionData = {
      planId: normalizedPlanId,
      planName: planName || (normalizedPlanId === 'STARTER' ? 'Starter Clinic' : normalizedPlanId === 'ENTERPRISE' ? 'Enterprise Hospital License' : 'Growth Super OPD'),
      doctorsLimit,
      billingCycle: billingCycle || 'MONTHLY',
      currency: currency || 'INR',
      hardwareAddon: !!hardwareAddon,
      totalAmount: finalTotalAmount,
      couponCode: appliedCouponInfo?.code || null,
      couponDiscount: appliedCouponInfo?.discountAmount || 0,
      paymentMethod: 'DODOPAYMENTS',
      paymentRef: paid.orderRef,
      providerPaymentId: paid.providerId,
      paymentStatus: 'TRIAL_AUTOPAY_AUTHORIZED',
      chargedToday: 0,
      isTrial: true,
      trialDays: 14,
      trialStartedAt: new Date().toISOString(),
      trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      firstDebitDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      firstDebitAmount: finalTotalAmount,
      autopay: true,
      autopayStatus: 'ACTIVE',
      autopayMandateProvider: 'DODO_PAYMENTS_RECURRING',
      tokenValidityPolicy: 'STRICT_CYCLE_EXPIRY',
      tokenValidityDays: cycleDays,
      rolloverAllowed: false, // Strict: Tokens expire on cycle end and do not roll over across plans
      tokenCreditsAllocated: initialTokens,
      tokenCreditsRemaining: initialTokens,
      cycleStartedAt: new Date().toISOString(),
      cycleExpiresAt: new Date(Date.now() + cycleDays * 24 * 60 * 60 * 1000).toISOString(),
      subscribedAt: new Date().toISOString(),
      status: 'ACTIVE',
      planStatus: 'ACTIVE',
      adminEmail: adminEmail || null,
    };

    const clinic = await prisma.clinic.create({
      data: {
        tenantId: tenant.id,
        name: hospitalName.trim(),
        slug: cleanSlug,
        address: fullAddress,
        contactPhone: phone?.trim() || null,
        openingHours: '09:00 AM - 08:00 PM',
        adminPassword: toStoredSecret(adminPassword.trim()),
        receptionPassword: toStoredSecret(subReception),
        settings: JSON.stringify(subscriptionData),
        services: {
          create: [
            { name: 'General Consultation', fee: 500, durationMinutes: 15 },
            { name: 'Specialist Consultation', fee: 800, durationMinutes: 20 },
            { name: 'Follow-up Consultation', fee: 250, durationMinutes: 10 },
          ],
        },
        doctors: {
          create: [
            {
              displayName: initialDoctorName?.trim() || 'Dr. Chief Consultant, MD',
              specialty: initialDoctorSpecialty?.trim() || 'General Medicine',
              roomNumber: initialDoctorRoom?.trim() || 'Cabin 1',
              active: true,
              pin: toStoredSecret(subPin),
              password: toStoredSecret(doctorPassword?.trim() || subPin),
            },
          ],
        },
      },
      include: {
        doctors: true,
        services: true,
      },
    });

    // Record the verified checkout in the ledger and mark it used so it can't provision twice.
    try {
      await prisma.payment.create({
        data: {
          clinicId: clinic.id,
          provider: 'DODOPAYMENTS',
          amount: 0, // 14-day trial: the first debit happens at trial end via the Dodo subscription
          currency: currency || 'INR',
          status: 'TRIAL_AUTHORIZED',
          providerOrderId: paid.orderRef,
          providerPaymentId: paid.providerId || null,
        },
      });
      await prisma.auditLog.create({
        data: {
          tenantId: tenant.id,
          action: 'SAAS_CHECKOUT_CONSUMED',
          entityType: 'SaasCheckout',
          entityId: paid.orderRef,
          metadata: JSON.stringify({ clinicId: clinic.id, slug: clinic.slug }),
        },
      });
    } catch (payErr) {
      console.warn('Subscription payment record log warning:', payErr);
    }

    res.status(201).json({
      success: true,
      message: `🎉 Congratulations! ${clinic.name} is now live on Queueless OS.`,
      data: {
        clinic: sanitizeClinic(clinic),
        sessionToken: signSession({ role: 'ADMIN', clinicId: clinic.id }),
        subscription: subscriptionData,
        // Generated only when the form sent none; shown once, only hashes are stored.
        initialLogins: { receptionLogin: subReception, doctorPin: subPin },
        invoiceId: `INV-${Date.now().toString().slice(-6)}`,
        adminUrl: `/admin`,
        checkInUrl: `/check-in/${clinic.slug}`,
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1c2. Universal Hospital Staff & Director Authentication (Supports Email, Slug, Phone, or Name)
clinicRouter.post('/login', async (req, res) => {
  try {
    const { identifier, password, role } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'Hospital identifier (Email, Slug, or Phone) and password are required' });
    }
    const cleanId = identifier.trim().toLowerCase();
    const isEmail = cleanId.includes('@');

    let clinic: any = null;

    if (isEmail) {
      // 1. Search in User accounts
      const user = await prisma.user.findFirst({
        where: { email: { equals: cleanId, mode: 'insensitive' } },
        include: {
          roles: {
            include: {
              clinic: { include: { doctors: true } },
            },
          },
          tenant: {
            include: {
              clinics: { include: { doctors: true } },
            },
          },
        },
      });

      if (user?.roles?.[0]?.clinic) {
        clinic = user.roles[0].clinic;
      } else if (user?.tenant?.clinics?.[0]) {
        clinic = user.tenant.clinics[0];
      }

      // 2. Search in clinic settings JSON for adminEmail
      if (!clinic) {
        const matchedClinics = await prisma.clinic.findMany({
          where: {
            settings: {
              contains: cleanId,
            },
          },
          include: { doctors: true },
        });
        if (matchedClinics.length > 0) {
          clinic = matchedClinics[0];
        }
      }
    }

    if (!clinic) {
      clinic = await prisma.clinic.findFirst({
        where: {
          OR: [
            { slug: cleanId },
            { id: identifier.trim() },
            { contactPhone: identifier.trim() },
            { name: { equals: identifier.trim(), mode: 'insensitive' } },
            { settings: { contains: cleanId } },
          ],
        },
        include: { doctors: true },
      });
    }

    if (!clinic) {
      return res.status(404).json({
        success: false,
        error: `Hospital not found with Email / ID "${identifier}". If you are a new clinic, please sign up and purchase a plan.`,
      });
    }

    const loginRole = role === 'DOCTOR' || role === 'RECEPTION' ? role : 'ADMIN';
    const result = await checkClinicLogin(clinic, loginRole, String(password));
    if (!result.ok) {
      const msg =
        loginRole === 'RECEPTION'
          ? 'Invalid reception desk password.'
          : loginRole === 'DOCTOR'
          ? 'Invalid doctor cabin PIN or password.'
          : 'Invalid hospital director admin password.';
      return res.status(401).json({ success: false, error: msg });
    }
    const matchedDoctorId: string | undefined = result.doctorId;
    const weakPassword = WEAK_DEFAULTS.has(String(password).trim());

    // Record Login Activity in AuditLog for Founder Dashboard
    try {
      await prisma.auditLog.create({
        data: {
          tenantId: clinic.tenantId,
          action: 'STAFF_LOGIN',
          entityType: 'Clinic',
          entityId: clinic.id,
          metadata: JSON.stringify({
            role: role || 'ADMIN',
            clinicName: clinic.name,
            clinicSlug: clinic.slug,
            identifier: cleanId,
            ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1',
            userAgent: req.headers['user-agent'] || 'Browser Client',
            timestamp: new Date().toISOString(),
          }),
        },
      });
    } catch (auditErr) {
      console.warn('[LOGIN AUDIT WARN]', auditErr);
    }

    const redirectUrl =
      role === 'DOCTOR'
        ? `/doctor/${clinic.slug}`
        : role === 'RECEPTION'
        ? `/reception/${clinic.slug}`
        : `/admin/${clinic.slug}`;

    res.json({
      success: true,
      data: {
        clinicId: clinic.id,
        name: clinic.name,
        slug: clinic.slug,
        role: role || 'ADMIN',
        doctorId: matchedDoctorId,
        mustChangePassword: weakPassword,
        sessionToken: signSession({
          role: (role === 'DOCTOR' || role === 'RECEPTION' ? role : 'ADMIN'),
          clinicId: clinic.id,
          ...(role === 'DOCTOR' && matchedDoctorId ? { doctorId: matchedDoctorId } : {}),
        }),
        clinic: {
          id: clinic.id,
          name: clinic.name,
          slug: clinic.slug,
          address: clinic.address,
          contactPhone: clinic.contactPhone,
        },
        redirectUrl,
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1c3. Founder (platform owner) login — password lives only in the FOUNDER_PASSWORD env var.
clinicRouter.post('/founder-login', async (req, res) => {
  const configured = String(process.env.FOUNDER_PASSWORD || '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length >= 12);
  if (configured.length === 0) {
    return res.status(503).json({
      success: false,
      error: 'Founder console is disabled: set FOUNDER_PASSWORD (12+ characters) on the server.',
    });
  }
  const given = Buffer.from(String(req.body?.password || ''), 'utf8');
  const ok = configured.some((p) => {
    const want = Buffer.from(p, 'utf8');
    return want.length === given.length && crypto.timingSafeEqual(want, given);
  });
  if (!ok) {
    return res.status(401).json({ success: false, error: 'Incorrect founder passkey.' });
  }
  return res.json({ success: true, sessionToken: signSession({ role: 'FOUNDER' }) });
});

// 1d. Hospital Sales / Demo Request
clinicRouter.post('/sales-inquiry', async (req, res) => {
  try {
    const { hospitalName, contactPerson, email, phone, city, bedCount, message } = req.body;
    console.log('[QUEUELESS SALES LEAD]', { hospitalName, contactPerson, email, phone, city, bedCount, message });
    res.json({
      success: true,
      message: 'Demo inquiry received! Our HealthTech enterprise team will connect within 2 hours.',
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 2. Public clinic info by slug (for QR scanning and booking)
clinicRouter.get('/public/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const clinic = await prisma.clinic.findFirst({
      where: {
        OR: [{ slug }, { id: slug }],
      },
      include: {
        doctors: true,
        services: {
          where: { active: true },
        },
      },
    });

    if (!clinic) {
      return res.status(404).json({ success: false, error: 'Clinic not found' });
    }

    const today = new Date().toISOString().split('T')[0];
    const doctorsWithLiveQueue = await Promise.all(
      clinic.doctors.map(async (doc) => {
        const waitingCount = await prisma.queueEntry.count({
          where: {
            clinicId: clinic.id,
            doctorId: doc.id,
            queueDate: today,
            status: 'WAITING',
          },
        });
        const activeConsult = await prisma.queueEntry.findFirst({
          where: {
            clinicId: clinic.id,
            doctorId: doc.id,
            queueDate: today,
            status: { in: ['CALLED', 'IN_CONSULTATION'] },
          },
          select: { token: true, status: true },
        });

        return {
          ...doc,
          waitingCount,
          currentlyServing: activeConsult?.token || null,
          estimatedWaitMinutes: waitingCount * 12,
          isAvailableNow: waitingCount === 0 && !activeConsult,
        };
      })
    );

    res.json({
      success: true,
      data: sanitizeClinic({
        ...clinic,
        doctors: doctorsWithLiveQueue,
      }),
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 3. Update Clinic Profile & Operating Hours (Admin)
clinicRouter.put('/:clinicId', skipReserved, requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { clinicId } = req.params;
    const { name, address, openingHours, contactPhone, logoUrl, followUpDays, settings } = req.body;
    const existingClinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { settings: true } });
    if (!existingClinic) {
      return res.status(404).json({ success: false, error: 'Clinic not found' });
    }

    const updated = await prisma.clinic.update({
      where: { id: clinicId },
      data: {
        name,
        address,
        openingHours,
        contactPhone,
        logoUrl: logoUrl !== undefined ? logoUrl : undefined,
        followUpDays: followUpDays !== undefined ? parseInt(followUpDays) : undefined,
        settings: settings ? mergeClinicSettings(existingClinic.settings, settings, isFounder(req)) : undefined,
      },
      include: {
        doctors: true,
        services: true,
      },
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated', { clinicId });

    res.json({ success: true, data: sanitizeClinic(updated) });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 4. Doctor Management (Add Doctor)
clinicRouter.post('/:clinicId/doctors', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { clinicId } = req.params;
    const {
      displayName,
      specialty,
      roomNumber,
      active,
      pin,
      password,
    } = req.body;

    if (!displayName || !specialty) {
      return res.status(400).json({ success: false, error: 'Doctor name and specialty are required' });
    }
    const chosenPin = pin ? String(pin).trim() : '';
    if (chosenPin && !/^\d{4,8}$/.test(chosenPin)) {
      return res.status(400).json({ success: false, error: 'Doctor PIN must be 4 to 8 digits.' });
    }
    const pinGenerated = !chosenPin;
    const newDoctorPin = chosenPin || randomPin();

    const doctor = await prisma.doctor.create({
      data: {
        clinicId,
        displayName,
        specialty,
        roomNumber: roomNumber || 'OPD Cabin',
        active: active !== undefined ? active : true,
        pin: toStoredSecret(newDoctorPin),
        password: toStoredSecret(password ? String(password).trim() : newDoctorPin),
      },
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({
      success: true,
      data: sanitizeDoctor(doctor),
      // Only when the admin did not choose a PIN: show the generated one once.
      ...(pinGenerated ? { generatedPin: newDoctorPin } : {}),
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 5. Update Doctor (Cabin, Specialty, Active status, PIN/Password)
clinicRouter.put('/:clinicId/doctors/:doctorId', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { doctorId, clinicId } = req.params;
    const { displayName, specialty, roomNumber, active, pin, password } = req.body;

    const updatePayload: any = {};
    if (displayName !== undefined) updatePayload.displayName = displayName;
    if (specialty !== undefined) updatePayload.specialty = specialty;
    if (roomNumber !== undefined) updatePayload.roomNumber = roomNumber;
    if (active !== undefined) updatePayload.active = active;
    if (pin !== undefined && pin !== null && String(pin).trim()) {
      if (!/^\d{4,8}$/.test(String(pin).trim())) {
        return res.status(400).json({ success: false, error: 'Doctor PIN must be 4 to 8 digits.' });
      }
      updatePayload.pin = toStoredSecret(String(pin));
    }
    if (password !== undefined && password !== null && String(password).trim()) {
      updatePayload.password = toStoredSecret(String(password));
    }

    const owned = await prisma.doctor.findFirst({ where: { id: doctorId, clinicId }, select: { id: true } });
    if (!owned) {
      return res.status(404).json({ success: false, error: 'Doctor not found in this hospital.' });
    }
    const updated = await prisma.doctor.update({
      where: { id: doctorId },
      data: updatePayload,
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({ success: true, data: sanitizeDoctor(updated) });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 5b. Doctor Direct Change Password / PIN
clinicRouter.patch('/:clinicId/doctors/:doctorId/password', requireStaff(['ADMIN', 'DOCTOR'], 'clinicId'), async (req, res) => {
  try {
    const { doctorId, clinicId } = req.params;
    const { currentPassword, newPassword, newPin } = req.body;

    if (!newPassword && !newPin) {
      return res.status(400).json({ success: false, error: 'New password or 4-digit PIN is required.' });
    }

    const doctor = await prisma.doctor.findUnique({
      where: { id: doctorId },
      include: { clinic: true },
    });

    if (!doctor || doctor.clinicId !== clinicId) {
      return res.status(404).json({ success: false, error: 'Doctor not found.' });
    }

    // Doctors may only change their own credentials, and must prove the current one.
    const actingAdmin = findStaff(req, clinicId, ['ADMIN']);
    if (!actingAdmin) {
      const self = findStaff(req, clinicId, ['DOCTOR']);
      if (!self || (self.doctorId && self.doctorId !== doctorId)) {
        return denyAuth(res, 403);
      }
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: 'Current password is required.' });
      }
    }

    // Verify current password if provided
    if (currentPassword) {
      const cleanCurrent = String(currentPassword).trim();
      const isValid =
        secretOk(cleanCurrent, doctor.password) ||
        secretOk(cleanCurrent, doctor.pin) ||
        secretOk(cleanCurrent, doctor.clinic.adminPassword);
      if (!isValid) {
        return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
      }
    }

    const updateData: any = {};
    if (newPassword) {
      if (String(newPassword).trim().length < 4) {
        return res.status(400).json({ success: false, error: 'New password is too short.' });
      }
      updateData.password = toStoredSecret(String(newPassword));
    }
    if (newPin) {
      if (!/^\d{4,8}$/.test(String(newPin).trim())) {
        return res.status(400).json({ success: false, error: 'PIN must be 4 to 8 digits.' });
      }
      updateData.pin = toStoredSecret(String(newPin));
    }

    const updated = await prisma.doctor.update({
      where: { id: doctorId },
      data: updateData,
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({
      success: true,
      message: 'Password / PIN updated successfully.',
      data: {
        id: updated.id,
        displayName: updated.displayName,
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 6. Delete / Deactivate Doctor
clinicRouter.delete('/:clinicId/doctors/:doctorId', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { doctorId, clinicId } = req.params;
    const del = await prisma.doctor.deleteMany({
      where: { id: doctorId, clinicId },
    });
    if (del.count === 0) {
      return res.status(404).json({ success: false, error: 'Doctor not found in this hospital.' });
    }

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({ success: true, message: 'Doctor removed' });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 7. Service Management (Add Service & Fee)
clinicRouter.post('/:clinicId/services', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { clinicId } = req.params;
    const { name, fee, durationMinutes } = req.body;

    if (!name || fee === undefined) {
      return res.status(400).json({ success: false, error: 'Service name and fee are required' });
    }

    const service = await prisma.service.create({
      data: {
        clinicId,
        name,
        fee: parseFloat(fee),
        durationMinutes: durationMinutes ? parseInt(durationMinutes) : 15,
        active: true,
      },
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({ success: true, data: service });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 8. Update Service & Fee
clinicRouter.put('/:clinicId/services/:serviceId', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { serviceId, clinicId } = req.params;
    const { name, fee, durationMinutes, active } = req.body;
    const ownedService = await prisma.service.findFirst({ where: { id: serviceId, clinicId }, select: { id: true } });
    if (!ownedService) {
      return res.status(404).json({ success: false, error: 'Service not found in this hospital.' });
    }

    const updated = await prisma.service.update({
      where: { id: serviceId },
      data: {
        name,
        fee: fee !== undefined ? parseFloat(fee) : undefined,
        durationMinutes: durationMinutes !== undefined ? parseInt(durationMinutes) : undefined,
        active,
      },
    });

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({ success: true, data: updated });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 9. Delete Service
clinicRouter.delete('/:clinicId/services/:serviceId', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { serviceId, clinicId } = req.params;
    const delSvc = await prisma.service.deleteMany({
      where: { id: serviceId, clinicId },
    });
    if (delSvc.count === 0) {
      return res.status(404).json({ success: false, error: 'Service not found in this hospital.' });
    }

    broadcastQueueUpdate(clinicId, 'clinic_profile_updated');

    res.json({ success: true, message: 'Service removed' });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 10. Role-based Authentication & Password Verification
clinicRouter.post('/auth/verify', async (req, res) => {
  try {
    const { role, password, clinicId, doctorId } = req.body;

    if (!clinicId || typeof clinicId !== 'string') {
      return res.status(400).json({ success: false, error: 'Hospital ID is required.' });
    }
    const defaultClinic = await prisma.clinic.findFirst({
      where: { id: clinicId },
      include: { doctors: true },
    });

    if (!defaultClinic) {
      return res.status(404).json({ success: false, error: 'Clinic not found' });
    }

    const cleanInput = String(password || '').trim();
    const weakPassword = WEAK_DEFAULTS.has(cleanInput);

    if (role === 'ADMIN') {
      const valid = (await checkClinicLogin(defaultClinic, 'ADMIN', cleanInput)).ok;
      if (!valid) {
        return res.status(401).json({ success: false, error: 'Incorrect Hospital Admin Password.' });
      }
      return res.json({
        success: true,
        role: 'ADMIN',
        clinicId: defaultClinic.id,
        clinicName: defaultClinic.name,
        name: 'Hospital Business Admin',
        mustChangePassword: weakPassword,
        sessionToken: signSession({ role: 'ADMIN', clinicId: defaultClinic.id }),
      });
    }

    if (role === 'RECEPTION') {
      const valid = (await checkClinicLogin(defaultClinic, 'RECEPTION', cleanInput)).ok;
      if (!valid) {
        return res.status(401).json({ success: false, error: 'Incorrect Reception Desk Password.' });
      }
      return res.json({
        success: true,
        role: 'RECEPTION',
        clinicId: defaultClinic.id,
        clinicName: defaultClinic.name,
        name: 'Reception Desk Officer',
        sessionToken: signSession({ role: 'RECEPTION', clinicId: defaultClinic.id }),
      });
    }

    if (role === 'DOCTOR') {
      if (!doctorId) {
        return res.status(400).json({ success: false, error: 'Doctor ID is required.' });
      }
      const doc = await prisma.doctor.findUnique({ where: { id: doctorId } });
      if (!doc || doc.clinicId !== defaultClinic.id) {
        return res.status(404).json({ success: false, error: 'Doctor not found.' });
      }
      const valid = (await checkClinicLogin(defaultClinic, 'DOCTOR', cleanInput, doc.id)).ok;
      if (!valid) {
        return res.status(401).json({ success: false, error: 'Incorrect Doctor PIN or Password.' });
      }
      return res.json({
        success: true,
        role: 'DOCTOR',
        clinicId: defaultClinic.id,
        doctorId: doc.id,
        name: doc.displayName,
        roomNumber: doc.roomNumber,
        specialty: doc.specialty,
        sessionToken: signSession({ role: 'DOCTOR', clinicId: defaultClinic.id, doctorId: doc.id }),
      });
    }

    return res.status(400).json({ success: false, error: 'Invalid role requested.' });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 11. Get Current Passwords / Security Settings (Admin Panel)
clinicRouter.get('/:clinicId/security', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { clinicId } = req.params;
    const clinic = await prisma.clinic.findUnique({
      where: { id: clinicId },
      include: {
        doctors: {
          select: {
            id: true,
            displayName: true,
            specialty: true,
            roomNumber: true,
            active: true,
            password: true,
            pin: true,
          },
        },
      },
    });

    if (!clinic) {
      return res.status(404).json({ success: false, error: 'Clinic not found' });
    }

    // Passwords are stored as hashes and are never sent back: the panel only sets new ones.
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        adminPassword: '',
        receptionPassword: '',
        adminPasswordSet: !!clinic.adminPassword,
        receptionPasswordSet: !!clinic.receptionPassword,
        doctors: clinic.doctors.map((d) => ({
          id: d.id,
          name: d.displayName,
          specialty: d.specialty,
          roomNumber: d.roomNumber,
          password: '',
          pin: '',
          pinSet: !!d.pin,
        })),
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 12. Update Passwords from Business Admin Panel
clinicRouter.put('/:clinicId/security', requireStaff(['ADMIN'], 'clinicId'), async (req, res) => {
  try {
    const { clinicId } = req.params;
    const { adminPassword, receptionPassword, doctorPasswords } = req.body;

    // Validate everything first so a bad doctor PIN can't leave a half-applied change.
    if (Array.isArray(doctorPasswords)) {
      for (const item of doctorPasswords) {
        const pinVal = item && typeof item.pin === 'string' ? item.pin.trim() : '';
        if (pinVal && !/^\d{4,8}$/.test(pinVal)) {
          return res.status(400).json({ success: false, error: 'Doctor PINs must be 4 to 8 digits.' });
        }
      }
    }

    const updateData: any = {};
    if (adminPassword && adminPassword.trim()) {
      if (adminPassword.trim().length < 8) {
        return res.status(400).json({
          success: false,
          error: 'Hospital Master Admin Password must be at least 8 characters long for clinical safety.',
        });
      }
      updateData.adminPassword = toStoredSecret(adminPassword);
    }
    if (receptionPassword && receptionPassword.trim()) {
      if (receptionPassword.trim().length < 6) {
        return res.status(400).json({
          success: false,
          error: 'Reception Desk Password must be at least 6 characters long.',
        });
      }
      updateData.receptionPassword = toStoredSecret(receptionPassword);
    }

    if (Object.keys(updateData).length > 0) {
      await prisma.clinic.update({
        where: { id: clinicId },
        data: updateData,
      });
    }

    // Update doctor passwords / PINs
    if (Array.isArray(doctorPasswords)) {
      for (const item of doctorPasswords) {
        if (!item || typeof item.doctorId !== 'string') continue;
        const newPw = typeof item.password === 'string' ? item.password.trim() : '';
        const newPin = typeof item.pin === 'string' ? item.pin.trim() : '';
        if (newPin && !/^\d{4,8}$/.test(newPin)) {
          return res.status(400).json({ success: false, error: 'Doctor PINs must be 4 to 8 digits.' });
        }
        if (!newPw && !newPin) continue;
        await prisma.doctor.updateMany({
          where: { id: item.doctorId, clinicId },
          data: {
            ...(newPw ? { password: toStoredSecret(newPw) } : {}),
            ...(newPin ? { pin: toStoredSecret(newPin) } : {}),
          },
        });
      }
    }

    res.json({
      success: true,
      message: 'Staff passwords and PINs successfully updated by Business Admin!',
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 7. Founder Subscription Plan & Premium Access Management
clinicRouter.patch('/:id/plan', requireFounder, async (req, res) => {
  try {
    const { id } = req.params;
    const { plan, planStatus, monthlyFee, commissionPercent, features, planExpiresAt } = req.body;

    const clinic = await prisma.clinic.findFirst({
      where: {
        OR: [{ id }, { slug: id }],
      },
    });

    if (!clinic) {
      return res.status(404).json({ success: false, error: 'Hospital not found' });
    }

    let existingSettings: any = {};
    try {
      existingSettings = clinic.settings ? JSON.parse(clinic.settings) : {};
    } catch (e) {}

    const updatedSettings = {
      ...existingSettings,
      plan: plan || existingSettings.plan || 'FREE_TRIAL',
      planStatus: planStatus || existingSettings.planStatus || 'ACTIVE',
      monthlyFee: monthlyFee !== undefined ? monthlyFee : (existingSettings.monthlyFee || 0),
      commissionPercent: commissionPercent !== undefined ? commissionPercent : (existingSettings.commissionPercent || 0),
      features: features !== undefined ? features : (existingSettings.features || {
        multiCabinVoice: true,
        cashfreePayment: true,
        whatsappAlerts: true,
        abdmBridge: true,
        customDomain: true,
      }),
      planExpiresAt: planExpiresAt || existingSettings.planExpiresAt || null,
      updatedAt: new Date().toISOString(),
    };

    const updatedClinic = await prisma.clinic.update({
      where: { id: clinic.id },
      data: {
        settings: JSON.stringify(updatedSettings),
      },
    });

    res.json({
      success: true,
      message: `Hospital subscription plan updated to ${updatedSettings.plan} (${updatedSettings.planStatus})!`,
      data: {
        id: updatedClinic.id,
        name: updatedClinic.name,
        slug: updatedClinic.slug,
        settings: updatedSettings,
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1c. Clinic / Hospital Google Sign-In Integration
clinicRouter.post('/google-login', async (req, res) => {
  try {
    const { idToken, role } = req.body;
    // Only trust the email inside a Google-signed Firebase ID token, never one sent by the browser.
    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified) {
      return res.status(401).json({ success: false, error: 'Google sign-in could not be verified. Please try again or use your staff password.' });
    }
    const cleanEmail = verified.email;

    let clinic: any = null;
    let grantedRole: 'ADMIN' | 'RECEPTION' | 'DOCTOR' | null = null;
    let grantedDoctorId: string | undefined;

    // 1. Explicit user accounts with clinic roles
    const user = await prisma.user.findFirst({
      where: { email: { equals: cleanEmail, mode: 'insensitive' } },
      include: { roles: { include: { clinic: { include: { doctors: true } } } }, doctor: true },
    });
    if (user?.roles?.length) {
      const wanted = user.roles.find((r) => r.role === role) || user.roles[0];
      clinic = wanted.clinic;
      const r = String(wanted.role).toUpperCase();
      grantedRole = r === 'DOCTOR' ? 'DOCTOR' : r === 'RECEPTION' || r === 'RECEPTIONIST' ? 'RECEPTION' : 'ADMIN';
      if (grantedRole === 'DOCTOR') grantedDoctorId = user.doctor?.id;
    }

    // 2. Hospital registered with this exact admin email
    if (!clinic) {
      const candidates = await prisma.clinic.findMany({
        where: { settings: { contains: cleanEmail } },
        include: { doctors: true },
      });
      clinic =
        candidates.find((c) => {
          try {
            return String(JSON.parse(c.settings || '{}').adminEmail || '').toLowerCase() === cleanEmail;
          } catch {
            return false;
          }
        }) || null;
      if (clinic) grantedRole = 'ADMIN';
    }

    // 3. Doctor linked to this Google account
    if (!clinic) {
      const matchedDoctor = await prisma.doctor.findFirst({
        where: { user: { email: { equals: cleanEmail, mode: 'insensitive' } } },
        include: { clinic: { include: { doctors: true } } },
      });
      if (matchedDoctor?.clinic) {
        clinic = matchedDoctor.clinic;
        grantedRole = 'DOCTOR';
        grantedDoctorId = matchedDoctor.id;
      }
    }

    if (!clinic || !grantedRole) {
      return res.status(404).json({
        success: false,
        error: `No hospital account is linked to ${cleanEmail}. Sign in with your hospital ID and password, or register your clinic first.`,
      });
    }

    const redirectUrl =
      grantedRole === 'DOCTOR'
        ? `/doctor/${clinic.slug}${grantedDoctorId ? `/${grantedDoctorId}` : ''}`
        : role === 'RECEPTION' || grantedRole === 'RECEPTION'
        ? `/reception/${clinic.slug}`
        : role === 'DOCTOR'
        ? `/doctor/${clinic.slug}`
        : `/admin/${clinic.slug}`;

    res.json({
      success: true,
      message: `Welcome back! Google account authenticated.`,
      data: {
        clinicId: clinic.id,
        name: clinic.name,
        slug: clinic.slug,
        role: grantedRole,
        doctorId: grantedDoctorId,
        sessionToken: signSession({ role: grantedRole, clinicId: clinic.id, ...(grantedDoctorId ? { doctorId: grantedDoctorId } : {}) }),
        redirectUrl,
        clinic: {
          id: clinic.id,
          name: clinic.name,
          slug: clinic.slug,
          address: clinic.address,
        },
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// ==========================================
// 14. Platform Coupon Code Management (Founder Admin + Signup Validation)
// ==========================================
async function getPlatformCoupons(): Promise<any[]> {
  try {
    const record = await prisma.auditLog.findFirst({
      where: { entityType: 'PLATFORM_COUPONS', entityId: 'GLOBAL' },
      orderBy: { timestamp: 'desc' },
    });
    if (record?.metadata) {
      return JSON.parse(record.metadata);
    }
  } catch (err) {
    console.warn('getPlatformCoupons warning:', err);
  }
  return [];
}

async function savePlatformCoupons(coupons: any[]) {
  let tenant = await prisma.tenant.findFirst();
  if (!tenant) {
    tenant = await prisma.tenant.create({
      data: { name: 'Queueless Platform Network', slug: 'queueless-platform' },
    });
  }
  const existing = await prisma.auditLog.findFirst({
    where: { entityType: 'PLATFORM_COUPONS', entityId: 'GLOBAL' },
  });
  if (existing) {
    await prisma.auditLog.update({
      where: { id: existing.id },
      data: { metadata: JSON.stringify(coupons), timestamp: new Date() },
    });
  } else {
    await prisma.auditLog.create({
      data: {
        tenantId: tenant.id,
        action: 'COUPONS_UPDATED',
        entityType: 'PLATFORM_COUPONS',
        entityId: 'GLOBAL',
        metadata: JSON.stringify(coupons),
      },
    });
  }
}

clinicRouter.get('/coupons', requireFounder, async (_req, res) => {
  try {
    const coupons = await getPlatformCoupons();
    res.json({ success: true, data: coupons });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.post('/coupons', requireFounder, async (req, res) => {
  try {
    const { code, discountType, discountValue, maxUses, expiresAt } = req.body;
    const cleanCode = (code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!cleanCode) {
      return res.status(400).json({ success: false, error: 'Valid coupon code is required (e.g. LAUNCH50).' });
    }
    const val = Number(discountValue);
    if (!val || val <= 0) {
      return res.status(400).json({ success: false, error: 'Discount value must be greater than 0.' });
    }
    const type = discountType === 'FLAT' ? 'FLAT' : 'PERCENT';
    if (type === 'PERCENT' && val > 100) {
      return res.status(400).json({ success: false, error: 'Percentage discount cannot exceed 100%.' });
    }

    const coupons = await getPlatformCoupons();
    if (coupons.some((c: any) => c.code === cleanCode)) {
      return res.status(400).json({ success: false, error: `Coupon "${cleanCode}" already exists.` });
    }

    const newCoupon = {
      code: cleanCode,
      discountType: type,
      discountValue: val,
      maxUses: maxUses ? Number(maxUses) : null,
      usedCount: 0,
      expiresAt: expiresAt || null,
      active: true,
      createdAt: new Date().toISOString(),
    };
    coupons.unshift(newCoupon);
    await savePlatformCoupons(coupons);
    res.status(201).json({ success: true, data: newCoupon });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.patch('/coupons/:code', requireFounder, async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    const coupons = await getPlatformCoupons();
    const idx = coupons.findIndex((c: any) => c.code === cleanCode);
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Coupon not found.' });
    }
    if (typeof req.body.active === 'boolean') {
      coupons[idx].active = req.body.active;
    }
    await savePlatformCoupons(coupons);
    res.json({ success: true, data: coupons[idx] });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.delete('/coupons/:code', requireFounder, async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    const coupons = await getPlatformCoupons();
    const filtered = coupons.filter((c: any) => c.code !== cleanCode);
    await savePlatformCoupons(filtered);
    res.json({ success: true });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.post('/coupons/validate', async (req, res) => {
  try {
    const { code, amount } = req.body;
    const cleanCode = (code || '').trim().toUpperCase();
    if (!cleanCode) {
      return res.status(400).json({ success: false, error: 'Please enter a coupon code.' });
    }
    const coupons = await getPlatformCoupons();
    const c = coupons.find((item: any) => item.code === cleanCode);
    if (!c) {
      return res.status(404).json({ success: false, error: 'Invalid coupon code.' });
    }
    if (!c.active) {
      return res.status(400).json({ success: false, error: 'This coupon code is currently paused.' });
    }
    if (c.expiresAt && new Date(c.expiresAt) <= new Date()) {
      return res.status(400).json({ success: false, error: 'This coupon code has expired.' });
    }
    if (c.maxUses && (c.usedCount || 0) >= Number(c.maxUses)) {
      return res.status(400).json({ success: false, error: 'This coupon code has reached its usage limit.' });
    }

    const baseAmount = Number(amount) || 0;
    const discountAmount = c.discountType === 'PERCENT'
      ? Math.round((baseAmount * Number(c.discountValue)) / 100)
      : Math.min(baseAmount, Number(c.discountValue));
    const finalAmount = Math.max(0, baseAmount - discountAmount);

    res.json({
      success: true,
      data: {
        code: c.code,
        discountType: c.discountType,
        discountValue: c.discountValue,
        discountAmount,
        finalAmount,
      },
    });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// ==========================================
// 15. Global Top Offer / Sale Bar (Controlled from Founder Admin)
// ==========================================
const DEFAULT_OFFER_BAR = {
  enabled: false,
  icon: '🎉',
  text: 'LAUNCH OFFER: Get 50% OFF your first 3 months on Queueless Healthcare OS!',
  badgeText: 'CODE: LAUNCH50',
  couponCode: 'LAUNCH50',
  ctaText: 'Claim Offer →',
  ctaUrl: '/signup',
  bgColor: '#0F172A',
  textColor: '#FFFFFF',
  badgeBgColor: '#10B981',
  badgeTextColor: '#FFFFFF',
  sticky: true,
};

clinicRouter.get('/offer-bar', async (_req, res) => {
  try {
    const record = await prisma.auditLog.findFirst({
      where: { entityType: 'PLATFORM_OFFER_BAR', entityId: 'GLOBAL' },
      orderBy: { timestamp: 'desc' },
    });
    const config = record?.metadata ? { ...DEFAULT_OFFER_BAR, ...JSON.parse(record.metadata) } : DEFAULT_OFFER_BAR;
    res.json({ success: true, data: config });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.put('/offer-bar', requireFounder, async (req, res) => {
  try {
    let tenant = await prisma.tenant.findFirst();
    if (!tenant) {
      tenant = await prisma.tenant.create({
        data: { name: 'Queueless Platform Network', slug: 'queueless-platform' },
      });
    }
    const nextConfig = {
      ...DEFAULT_OFFER_BAR,
      ...req.body,
      enabled: Boolean(req.body.enabled),
      sticky: req.body.sticky !== undefined ? Boolean(req.body.sticky) : true,
    };
    const existing = await prisma.auditLog.findFirst({
      where: { entityType: 'PLATFORM_OFFER_BAR', entityId: 'GLOBAL' },
    });
    if (existing) {
      await prisma.auditLog.update({
        where: { id: existing.id },
        data: { metadata: JSON.stringify(nextConfig), timestamp: new Date() },
      });
    } else {
      await prisma.auditLog.create({
        data: {
          tenantId: tenant.id,
          action: 'OFFER_BAR_UPDATED',
          entityType: 'PLATFORM_OFFER_BAR',
          entityId: 'GLOBAL',
          metadata: JSON.stringify(nextConfig),
        },
      });
    }
    res.json({ success: true, data: nextConfig });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// ==========================================
// 16. Global Social & Site Links (Controlled from Founder Admin)
// ==========================================
const DEFAULT_SITE_LINKS = {
  instagramUrl: 'https://instagram.com/queueless',
  youtubeUrl: 'https://youtube.com/@queueless',
  twitterUrl: 'https://twitter.com/queueless',
  linkedinUrl: 'https://linkedin.com/company/queueless',
  contactEmail: 'contact@queuelesslabs.com',
  whatsappSupportUrl: 'https://wa.me/919876543210',
};

clinicRouter.get('/site-links', async (_req, res) => {
  try {
    const record = await prisma.auditLog.findFirst({
      where: { entityType: 'PLATFORM_SITE_LINKS', entityId: 'GLOBAL' },
      orderBy: { timestamp: 'desc' },
    });
    const links = record?.metadata ? { ...DEFAULT_SITE_LINKS, ...JSON.parse(record.metadata) } : DEFAULT_SITE_LINKS;
    res.json({ success: true, data: links });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

clinicRouter.put('/site-links', requireFounder, async (req, res) => {
  try {
    let tenant = await prisma.tenant.findFirst();
    if (!tenant) {
      tenant = await prisma.tenant.create({
        data: { name: 'Queueless Platform Network', slug: 'queueless-platform' },
      });
    }
    const nextLinks = { ...DEFAULT_SITE_LINKS, ...req.body };
    const existing = await prisma.auditLog.findFirst({
      where: { entityType: 'PLATFORM_SITE_LINKS', entityId: 'GLOBAL' },
    });
    if (existing) {
      await prisma.auditLog.update({
        where: { id: existing.id },
        data: { metadata: JSON.stringify(nextLinks), timestamp: new Date() },
      });
    } else {
      await prisma.auditLog.create({
        data: {
          tenantId: tenant.id,
          action: 'SITE_LINKS_UPDATED',
          entityType: 'PLATFORM_SITE_LINKS',
          entityId: 'GLOBAL',
          metadata: JSON.stringify(nextLinks),
        },
      });
    }
    res.json({ success: true, data: nextLinks });
  } catch (error) {
    (console.error('[clinic.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});
