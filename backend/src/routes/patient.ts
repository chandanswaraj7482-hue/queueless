import { Router } from 'express';
import { prisma } from '../prisma';
import { signSession, normalizeMobile, findPatient, findStaff, ALL_STAFF, denyAuth, hashSecret, verifySecret, isHashedSecret } from '../auth';
import { verifyFirebaseIdToken } from '../firebaseAuth';

const nameNorm = (v: unknown) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
/** Exact full-name match, or exact first-name match. */
const namesMatch = (input: unknown, actual: unknown) => {
  const a = nameNorm(actual);
  const i = nameNorm(input);
  return i.length >= 2 && (a === i || a.split(' ')[0] === i);
};
/** Patients whose stored mobile normalizes to exactly this 10-digit number. */
async function patientsByExactMobile(mobile10: string) {
  if (mobile10.length < 10) return [];
  const candidates = await prisma.patient.findMany({ where: { mobile: { contains: mobile10.slice(-4) } }, take: 500 });
  return candidates.filter((p) => normalizeMobile(p.mobile) === mobile10);
}
const secretOf = (p: { emergencyContact?: string | null } | null | undefined): string | null =>
  p?.emergencyContact && /^(PWD|PIN):/.test(p.emergencyContact) ? p.emergencyContact.replace(/^PWD:|^PIN:/, '').trim() : null;
const patientSessionFor = (mobile: string | null | undefined) => {
  const m = normalizeMobile(mobile);
  return m.length === 10 ? signSession({ role: 'PATIENT', mobile: m }) : undefined;
};

export const patientRouter = Router();

// 1. Check Follow-up Eligibility (e.g., within 15 days of last visit)
patientRouter.get('/check-eligibility', async (req, res) => {
  try {
    const { clinicId, mobile, doctorId } = req.query;

    if (!clinicId || !mobile) {
      return res.status(400).json({ success: false, error: 'clinicId and mobile are required' });
    }

    const clinic = await prisma.clinic.findUnique({
      where: { id: clinicId as string },
    });

    if (!clinic) {
      return res.status(404).json({ success: false, error: 'Clinic not found' });
    }

    const followUpWindowDays = clinic.followUpDays || 15;

    // Find patient by mobile
    const patient = await prisma.patient.findFirst({
      where: {
        tenantId: clinic.tenantId,
        mobile: mobile as string,
      },
    });

    if (!patient) {
      return res.json({
        success: true,
        data: {
          isFollowUpEligible: false,
          message: 'New patient registration',
        },
      });
    }

    // Check last completed or paid visit for this doctor (or clinic)
    const whereClause: any = {
      clinicId: clinic.id,
      patientId: patient.id,
      paymentStatus: 'PAID',
    };

    if (doctorId && typeof doctorId === 'string') {
      whereClause.doctorId = doctorId;
    }

    const lastVisit = await prisma.queueEntry.findFirst({
      where: whereClause,
      orderBy: { joinedAt: 'desc' },
      include: { doctor: true },
    });

    if (!lastVisit) {
      return res.json({
        success: true,
        data: {
          isFollowUpEligible: false,
          message: 'First time consulting this doctor',
        },
      });
    }

    // Calculate days elapsed
    const now = new Date();
    const visitDate = new Date(lastVisit.joinedAt);
    const diffTime = Math.abs(now.getTime() - visitDate.getTime());
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

    const parsedSettings = typeof clinic.settings === 'string' ? JSON.parse(clinic.settings || '{}') : (clinic.settings || {});
    const isFree = parsedSettings.isFreeFollowUp !== false;
    const followUpFee = isFree ? 0 : (parsedSettings.followUpFeeAmount ?? 0);

    if (diffDays <= followUpWindowDays) {
      const daysRemaining = followUpWindowDays - diffDays;
      const expiryDate = new Date(visitDate.getTime() + followUpWindowDays * 24 * 60 * 60 * 1000)
        .toISOString()
        .split('T')[0];

      return res.json({
        success: true,
        data: {
          isFollowUpEligible: true,
          isFreeFollowUp: isFree,
          followUpFee,
          // No name, date or doctor here: anyone can type a mobile number into this form.
          daysRemaining,
          expiryDate,
          message: isFree
            ? `15-Day Free Follow-Up Active (₹0 Fee)! Visited ${diffDays === 0 ? 'today' : `${diffDays} days ago`}. Valid till ${expiryDate}.`
            : `Follow-up OPD active (₹${followUpFee})! Visited ${diffDays === 0 ? 'today' : `${diffDays} days ago`}. Valid till ${expiryDate}.`,
        },
      });
    }

    return res.json({
      success: true,
      data: {
        isFollowUpEligible: false,
        message: `Previous follow-up window (${followUpWindowDays} days) expired ${diffDays - followUpWindowDays} days ago.`,
      },
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1.5 Verify Previous Visit Reference Number for 15-Day Free Follow-Up
patientRouter.get('/verify-reference', async (req, res) => {
  try {
    const { reference, clinicId, doctorId, mobile } = req.query;
    const mobileDigits = typeof mobile === 'string' ? mobile.replace(/\D/g, '') : '';
    if (mobileDigits.length < 7 || typeof clinicId !== 'string' || !clinicId) {
      return res.status(400).json({ success: false, error: 'Mobile number and hospital are required to verify a previous visit.' });
    }

    if (!reference || typeof reference !== 'string') {
      return res.status(400).json({ success: false, error: 'Reference number or token ID is required' });
    }

    const cleanRef = reference.trim().toUpperCase();

    if (cleanRef.length < 3) {
      return res.json({
        success: true,
        data: {
          isValid: false,
          reference: cleanRef,
          message: 'Invalid reference format. Please enter a valid Token ID (e.g. CMX-104 or A-116).',
        },
      });
    }

    // Only this mobile number's own visits count, so a guessed token number is useless.
    const candidates = await prisma.queueEntry.findMany({
      where: {
        OR: [
          { token: { equals: cleanRef, mode: 'insensitive' } },
          { publicToken: { equals: reference.trim() } },
        ],
        clinic: { OR: [{ id: clinicId }, { slug: clinicId }] },
        paymentStatus: { in: ['PAID', 'FREE_FOLLOW_UP'] },
      },
      include: { doctor: true, patient: true, clinic: true },
      orderBy: { joinedAt: 'desc' },
      take: 25,
    });
    const last10 = (v: string | null | undefined) => String(v || '').replace(/\D/g, '').slice(-10);
    const entry = candidates.find((c) => last10(c.patient?.mobile) === mobileDigits.slice(-10));

    if (entry) {
      const now = new Date();
      const visitDate = new Date(entry.joinedAt);
      const diffDays = Math.floor(Math.abs(now.getTime() - visitDate.getTime()) / (1000 * 60 * 60 * 24));
      const followUpWindowDays = entry.clinic?.followUpDays || 15;

      if (diffDays <= followUpWindowDays) {
        return res.json({
          success: true,
          data: {
            isValid: true,
            reference: entry.token,
            doctorName: entry.doctor?.displayName,
            visitDate: entry.queueDate || visitDate.toISOString().split('T')[0],
            daysAgo: diffDays,
            daysRemaining: followUpWindowDays - diffDays,
            message: `Verified: Consulted with ${entry.doctor?.displayName || 'Doctor'} on ${entry.queueDate || 'recent visit'} (${diffDays === 0 ? 'Today' : `${diffDays} days ago`}). 15-Day Free Follow-Up Approved!`,
          },
        });
      } else {
        return res.json({
          success: true,
          data: {
            isValid: false,
            reference: entry.token,
            doctorName: entry.doctor?.displayName,
            visitDate: entry.queueDate || visitDate.toISOString().split('T')[0],
            daysAgo: diffDays,
            message: `Expired: Previous consult was ${diffDays} days ago (> ${followUpWindowDays} days limit). Free Follow-Up expired.`,
          },
        });
      }
    }

    return res.json({
      success: true,
      data: {
        isValid: false,
        reference: cleanRef,
        message: 'We could not find that token for this mobile number at this hospital.',
      },
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// Helper to format comprehensive patient health vault data
const formatPatientDataHelper = (
  primaryPatient: any,
  allQueueEntries: any[],
  storedSecret: string | null = null,
  fallbackMobile = ''
) => {
  const today = new Date().toISOString().split('T')[0];
  const activeToday =
    allQueueEntries.find(
      (e) =>
        (e.queueDate === today || e.status === 'WAITING' || e.status === 'CALLED' || e.status === 'IN_CONSULTATION') &&
        e.status !== 'COMPLETED'
    ) || allQueueEntries[0] || null;

  const followUpPasses: any[] = [];
  const seenDoctors = new Set();

  allQueueEntries.forEach((entry) => {
    if (entry.doctor && !seenDoctors.has(entry.doctorId) && entry.paymentStatus === 'PAID') {
      seenDoctors.add(entry.doctorId);
      const visitDate = new Date(entry.joinedAt);
      const diffDays = Math.floor((new Date().getTime() - visitDate.getTime()) / (1000 * 60 * 60 * 24));
      const clinicWindow = entry.clinic?.followUpDays || 15;
      if (diffDays <= clinicWindow) {
        followUpPasses.push({
          doctorName: entry.doctor?.displayName,
          specialty: entry.doctor?.specialty,
          roomNumber: entry.doctor?.roomNumber,
          clinicName: entry.clinic?.name || 'Queueless Hospital',
          clinicSlug: entry.clinic?.slug || 'city-health',
          lastVisitDate: entry.queueDate,
          daysRemaining: clinicWindow - diffDays,
        });
      }
    }
  });

  return {
    patient: {
      id: primaryPatient?.id || 'p-guest',
      name: primaryPatient?.name || 'Patient',
      mobile: primaryPatient?.mobile || fallbackMobile,
      email: primaryPatient?.email || null,
      age: primaryPatient?.age || null,
      gender: primaryPatient?.gender || null,
      bloodGroup: primaryPatient?.bloodGroup || null,
      address: primaryPatient?.address || null,
      emergencyContact: primaryPatient?.emergencyContact || null,
    },
    activeToken: activeToday
      ? {
          id: activeToday.id,
          token: activeToday.token,
          publicToken: activeToday.publicToken,
          status: activeToday.status,
          clinicName: activeToday.clinic?.name || 'Queueless Hospital',
          clinicSlug: activeToday.clinic?.slug || 'city-health',
          doctorName: activeToday.doctor?.displayName,
          roomNumber: activeToday.doctor?.roomNumber,
          feeAmount: activeToday.feeAmount,
          paymentStatus: activeToday.paymentStatus,
          isFollowUp: activeToday.isFollowUp,
        }
      : null,
    hasVaultPassword: !!storedSecret,
    followUpPasses,
    totalVisits: allQueueEntries.length,
    totalHospitals: Array.from(new Set(allQueueEntries.map((e) => e.clinic?.name || 'Hospital'))).length,
    history: allQueueEntries.map((e) => ({
      id: e.id,
      token: e.token,
      publicToken: e.publicToken,
      queueDate: e.queueDate,
      status: e.status,
      visitReason: e.visitReason,
      doctorName: e.doctor?.displayName || 'General OPD',
      roomNumber: e.doctor?.roomNumber || 'Room 1',
      clinicName: e.clinic?.name || 'Queueless Hospital',
      clinicSlug: e.clinic?.slug || 'city-health',
      feeAmount: e.feeAmount,
      paymentStatus: e.paymentStatus,
      isFollowUp: e.isFollowUp,
      followUpNote: e.followUpNote,
      diagnosis: e.diagnosis,
      prescriptionJson: e.prescriptionJson,
      hasPrescription: !!e.prescriptionJson || !!e.diagnosis,
      joinedAt: e.joinedAt,
      completedAt: e.completedAt,
      paymentMethod: e.payment?.provider || 'CASH',
    })),
  };
};

// 2. Patient Secure Login, Token Tracking & Universal Multi-Hospital Medical/Visit History
patientRouter.post('/login', async (req, res) => {
  try {
    const { mobile, pin, password, token, patientName, email, identifier, name } = req.body;

    // A. 3-FACTOR TRACK & VERIFY: NAME + TOKEN NUMBER + MOBILE/EMAIL
    if (token) {
      const cleanToken = String(token).trim();
      const inputName = String(patientName || name || '').trim().toLowerCase();
      const inputContact = String(identifier || mobile || email || '').trim();
      const digitsOnly = inputContact.replace(/\D/g, '');
      const phoneSuffix = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
      const cleanDigits = cleanToken.replace(/\D/g, '');

      // Find matching queue entries across all hospitals (fast direct index match with limit)
      let entries = await prisma.queueEntry.findMany({
        where: {
          OR: [
            { publicToken: cleanToken },
            { token: cleanToken },
            { token: cleanToken.toUpperCase() },
            { token: cleanToken.replace(/^[A-Z]-?/i, '') },
            ...(cleanDigits ? [{ token: cleanDigits }] : []),
          ],
        },
        include: {
          patient: true,
          doctor: true,
          clinic: true,
          payment: true,
        },
        orderBy: { joinedAt: 'desc' },
        take: 10,
      });

      // Fallback substring match only if direct indexed match returned nothing
      if (entries.length === 0 && cleanDigits) {
        entries = await prisma.queueEntry.findMany({
          where: {
            token: { contains: cleanDigits },
          },
          include: {
            patient: true,
            doctor: true,
            clinic: true,
            payment: true,
          },
          orderBy: { joinedAt: 'desc' },
          take: 5,
        });
      }

      if (entries.length === 0) {
        return res.status(404).json({
          success: false,
          error: `Token "${cleanToken}" not found. Please double-check your token number (e.g. A-101, A-118).`,
        });
      }

      // Strictly require Patient Full Name and Mobile/Email for verification
      if (!inputName || !inputContact) {
        return res.status(400).json({
          success: false,
          error: 'Patient Full Name and Mobile/Email are required to track this token.',
        });
      }

      // Strictly verify that patient's name AND contact match the database record for this token
      const matched = entries.find((e) => {
        const p = e.patient;
        if (!p) return false;
        const nameMatches = namesMatch(inputName, p.name);
        const contactMatches = Boolean(
          (p.email && p.email.toLowerCase() === inputContact.toLowerCase()) ||
          (p.mobile && phoneSuffix.length === 10 && normalizeMobile(p.mobile) === phoneSuffix)
        );
        return nameMatches && contactMatches;
      });

      if (!matched) {
        return res.status(403).json({
          success: false,
          error: `Verification failed: The entered Patient Name and Mobile/Email do not match the hospital records for Token "${cleanToken}". Please check your details or prescription slip.`,
        });
      }

      // Strictly enforce 15-day validity window for token tracking & free follow-up
      const visitTime = matched.joinedAt || (matched.queueDate ? new Date(matched.queueDate) : new Date());
      const diffMs = Date.now() - new Date(visitTime).getTime();
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

      if (diffDays > 15) {
        return res.status(403).json({
          success: false,
          error: `Token validity expired (>15 days): Token "${cleanToken}" was registered on ${new Date(visitTime).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} (${diffDays} days ago). Under hospital policy, token tracking & free follow-up review validity is strictly 15 days. For visits older than 15 days, please register for a fresh OPD consultation or log in with your registered account password.`,
          expired: true,
          diffDays,
          maxDays: 15,
        });
      }

      // Fetch all entries for this patient to assemble complete medical details (Indexed fast query)
      const patientId = matched.patientId;
      const patientMobile = matched.patient?.mobile || inputContact;
      let allPatientEntries: any[] = [];
      if (patientId) {
        allPatientEntries = await prisma.queueEntry.findMany({
          where: { patientId },
          include: {
            doctor: true,
            service: true,
            clinic: true,
            payment: true,
            patient: true,
          },
          orderBy: { joinedAt: 'desc' },
          take: 25,
        });
      }
      if (allPatientEntries.length === 0) {
        allPatientEntries = [matched];
      }

      const portalData = formatPatientDataHelper(
        matched.patient,
        allPatientEntries.length > 0 ? allPatientEntries : [matched],
        null,
        patientMobile
      );

      return res.json({
        success: true,
        publicToken: matched.publicToken,
        sessionToken: patientSessionFor(matched.patient?.mobile),
        data: {
          ...portalData,
          followUpEligible: true,
          followUpDaysRemaining: Math.max(0, 15 - diffDays),
          visitDaysAgo: diffDays,
          visitDateFormatted: new Date(visitTime).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
        },
        message: `Identity verified! Valid for 15-day follow-up (${Math.max(0, 15 - diffDays)} days remaining).`,
      });
    }

    // B. FULL VAULT LOGIN BY REGISTERED MOBILE NUMBER OR EMAIL
    const inputStr = String(mobile || email || identifier || '').trim();
    if (!inputStr) {
      return res.status(400).json({ success: false, error: 'Mobile number or Registered Email is required' });
    }

    const isEmail = inputStr.includes('@');
    const cleanMobile = inputStr.replace(/\D/g, '');
    const searchSuffix = cleanMobile.slice(-10);
    if (!isEmail && searchSuffix.length < 10) {
      return res.status(400).json({ success: false, error: 'Please enter your full 10-digit mobile number.' });
    }

    // Find all patient profiles with this exact mobile or email across all clinics/tenants
    const matchingPatients = isEmail
      ? await prisma.patient.findMany({ where: { email: { equals: inputStr, mode: 'insensitive' } }, take: 10 })
      : (await patientsByExactMobile(searchSuffix)).slice(0, 10);

    const patientIds = matchingPatients.map((p) => p.id);

    // Query all queue entries across all hospitals where this patient visited (Indexed fast query)
    const whereClause: any =
      patientIds.length > 0
        ? { patientId: { in: patientIds } }
        : {
            id: '__none__',
          };

    const allQueueEntries: any[] = await prisma.queueEntry.findMany({
      where: whereClause,
      orderBy: { joinedAt: 'desc' },
      take: 25,
      include: {
        doctor: true,
        service: true,
        clinic: true,
        payment: true,
        patient: true,
      },
    });

    if (matchingPatients.length === 0 && allQueueEntries.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No registered patient record found for "${inputStr}". Please register for an OPD token first or check the number.`,
      });
    }

    // Find if patient has a user-created Password/PIN stored
    let storedSecret: string | null = null;
    for (const p of matchingPatients) {
      if (p.emergencyContact && (p.emergencyContact.startsWith('PWD:') || p.emergencyContact.startsWith('PIN:'))) {
        storedSecret = p.emergencyContact.replace(/^PWD:|^PIN:/, '').trim();
        break;
      }
    }
    if (!storedSecret) {
      for (const qe of allQueueEntries) {
        if (qe.patient?.emergencyContact && (qe.patient.emergencyContact.startsWith('PWD:') || qe.patient.emergencyContact.startsWith('PIN:'))) {
          storedSecret = qe.patient.emergencyContact.replace(/^PWD:|^PIN:/, '').trim();
          break;
        }
      }
    }

    const enteredSecret = String(password || pin || '').trim();

    if (!enteredSecret) {
      return res.status(400).json({
        success: false,
        error: 'Password is required to access your confidential medical vault.',
      });
    }

    if (!storedSecret) {
      return res.status(404).json({
        success: false,
        error: 'No password has been set for this account yet. Please click "Create Account Here" below to register a password for your health vault.',
      });
    }

    if (!verifySecret(enteredSecret, storedSecret)) {
      return res.status(401).json({
        success: false,
        error: 'Incorrect Password. Please enter the password you created when registering your health vault.',
      });
    }

    const primaryPatient = matchingPatients[0] || allQueueEntries[0]?.patient || {
      id: 'guest-patient',
      name: 'Patient',
      mobile: inputStr,
      email: isEmail ? inputStr : null,
      age: null,
      gender: null,
      bloodGroup: null,
      address: null,
      emergencyContact: null,
    };

    // Transparently upgrade legacy plaintext vault passwords to a scrypt hash.
    if (!isHashedSecret(storedSecret)) {
      const hashed = `PWD:${hashSecret(enteredSecret)}`;
      for (const p of matchingPatients) {
        if (secretOf(p)) await prisma.patient.update({ where: { id: p.id }, data: { emergencyContact: hashed } }).catch(() => {});
      }
    }

    const portalData = formatPatientDataHelper(
      primaryPatient,
      allQueueEntries,
      storedSecret,
      inputStr
    );

    return res.json({
      success: true,
      sessionToken: patientSessionFor((primaryPatient as any)?.mobile || (isEmail ? null : searchSuffix)),
      data: portalData,
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 2b. Set or Create Patient Vault Security Password / Account Credentials
patientRouter.post(['/set-pin', '/set-password'], async (req, res) => {
  try {
    const { mobile, pin, password, name } = req.body;
    const inputStr = String(mobile || '').trim();
    const rawSecret = String(password || pin || '').trim();
    if (!inputStr || !rawSecret) {
      return res.status(400).json({ success: false, error: 'Mobile number or Email and Password are required.' });
    }

    if (rawSecret.length < 8) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters long for HIPAA/ABDM clinical health record security.' });
    }

    const hasLetters = /[a-zA-Z]/.test(rawSecret);
    const hasNumbers = /[0-9]/.test(rawSecret);
    if (!hasLetters || !hasNumbers) {
      return res.status(400).json({ success: false, error: 'Password must contain both letters and numbers for secure medical record protection.' });
    }

    const weakSecrets = ['1234', '0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1212', '4321', '2580', '0123', 'password', '123456'];
    if (weakSecrets.includes(rawSecret.toLowerCase())) {
      return res.status(400).json({
        success: false,
        error: `Security Rule: "${rawSecret}" is too simple and easily guessed. Please select a secure password or custom code.`,
      });
    }

    const isEmail = inputStr.includes('@');
    const cleanMobile = inputStr.replace(/\D/g, '');
    const searchSuffix = cleanMobile.slice(-10);
    if (!isEmail && searchSuffix.length < 10) {
      return res.status(400).json({ success: false, error: 'Please enter your full 10-digit mobile number.' });
    }

    const patients = isEmail
      ? await prisma.patient.findMany({ where: { email: { equals: inputStr, mode: 'insensitive' } } })
      : await patientsByExactMobile(searchSuffix);

    // Without SMS OTP we can't prove someone owns a brand-new number, so a vault can only be
    // created for a number that already has hospital visits (proved with a visit token below).
    if (patients.length === 0) {
      return res.status(404).json({
        success: false,
        code: 'NO_VISITS_FOR_NUMBER',
        error: 'No hospital visits found for this number yet. After your first check-in, use the token number on your slip to create your vault.',
      });
    }

    // Ownership proof — otherwise anyone could take over a stranger's medical vault by phone number.
    if (patients.length > 0) {
      const { currentPassword, publicToken, token } = req.body;
      const existingSecret = patients.map(secretOf).find(Boolean) || null;
      const loggedInAsPatient = patients.some((p) => findPatient(req, p.mobile));
      let proven = loggedInAsPatient;
      if (!proven && existingSecret && currentPassword) {
        proven = verifySecret(String(currentPassword).trim(), existingSecret);
      }
      if (!proven && !existingSecret && (publicToken || token)) {
        const ids = patients.map((p) => p.id);
        const visit = await prisma.queueEntry.findFirst({
          where: {
            patientId: { in: ids },
            OR: [
              ...(publicToken ? [{ publicToken: String(publicToken).trim() }] : []),
              ...(token ? [{ token: String(token).trim().toUpperCase() }] : []),
            ],
          },
          include: { patient: true },
        });
        // A short token (A-101) is guessable, so it must come with the registered name.
        proven = !!visit && (!!publicToken && visit.publicToken === String(publicToken).trim() || namesMatch(name, visit.patient?.name));
      }
      if (!proven) {
        return res.status(403).json({
          success: false,
          code: existingSecret ? 'PASSWORD_ALREADY_SET' : 'OWNERSHIP_PROOF_REQUIRED',
          error: existingSecret
            ? 'A password is already set for this number. Please log in, or enter your current password to change it.'
            : 'To protect your medical records, enter the token number from your OPD slip (e.g. A-101) together with your registered name.',
        });
      }
    }
    const storedHash = `PWD:${hashSecret(rawSecret)}`;

    let primaryPatient = patients[0];
    if (patients.length > 0) {
      for (const p of patients) {
        await prisma.patient.update({
          where: { id: p.id },
          data: {
            emergencyContact: storedHash,
            name: name && name.trim() ? name.trim() : p.name,
          },
        });
      }
    } else {
      const defaultTenant = await prisma.tenant.findFirst();
      if (defaultTenant) {
        primaryPatient = await prisma.patient.create({
          data: {
            tenantId: defaultTenant.id,
            name: name && name.trim() ? name.trim() : 'Patient',
            mobile: isEmail ? '' : cleanMobile,
            email: isEmail ? inputStr : null,
            emergencyContact: storedHash,
          },
        });
      }
    }

    // Retrieve all patient queue entries to build instant portal payload
    const allQueueEntries = await prisma.queueEntry.findMany({
      where: {
        patientId: { in: patients.length ? patients.map((p) => p.id) : [primaryPatient?.id || '__none__'] },
      },
      orderBy: { joinedAt: 'desc' },
      include: {
        doctor: true,
        service: true,
        clinic: true,
        payment: true,
        patient: true,
      },
    });

    const portalData = formatPatientDataHelper(
      primaryPatient || { id: 'p-new', name: name || 'Patient', mobile: cleanMobile, email: isEmail ? inputStr : null },
      allQueueEntries,
      rawSecret,
      inputStr
    );

    res.json({
      success: true,
      sessionToken: patientSessionFor(primaryPatient?.mobile || (isEmail ? null : searchSuffix)),
      data: portalData,
      message: 'Universal Health Vault Password successfully created! You can now log in anytime to access and download your medical records.',
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 3. Patient History by Mobile (Safe GET)
patientRouter.get('/history/:mobile', async (req, res) => {
  try {
    const { mobile } = req.params;
    if (!findPatient(req, mobile) && !(req.principals || []).some((p) => p.role === 'FOUNDER')) {
      return denyAuth(res, (req.principals || []).length ? 403 : 401);
    }

    const patient = await prisma.patient.findFirst({
      where: { mobile },
      include: {
        queueEntries: {
          orderBy: { joinedAt: 'desc' },
          include: {
            doctor: true,
            service: true,
            clinic: true,
            payment: true,
          },
        },
      },
    });

    if (!patient) {
      return res.status(404).json({
        success: false,
        error: 'No patient record found for this mobile number.',
      });
    }

    const today = new Date().toISOString().split('T')[0];
    const activeToday = patient.queueEntries.find(
      (e) => e.queueDate === today && (e.status === 'WAITING' || e.status === 'CALLED' || e.status === 'IN_CONSULTATION')
    );

    // Calculate active free follow-ups for any doctor
    const followUpPasses: any[] = [];
    const seenDoctors = new Set();

    patient.queueEntries.forEach((entry) => {
      if (entry.doctor && !seenDoctors.has(entry.doctorId) && entry.paymentStatus === 'PAID') {
        seenDoctors.add(entry.doctorId);
        const visitDate = new Date(entry.joinedAt);
        const diffDays = Math.floor((new Date().getTime() - visitDate.getTime()) / (1000 * 60 * 60 * 24));
        const clinicWindow = entry.clinic.followUpDays || 15;
        if (diffDays <= clinicWindow) {
          followUpPasses.push({
            doctorName: entry.doctor.displayName,
            specialty: entry.doctor.specialty,
            roomNumber: entry.doctor.roomNumber,
            lastVisitDate: entry.queueDate,
            daysRemaining: clinicWindow - diffDays,
          });
        }
      }
    });

    res.json({
      success: true,
      data: {
        patient: {
          id: patient.id,
          name: patient.name,
          mobile: patient.mobile,
          email: patient.email,
          age: patient.age,
          gender: patient.gender,
          bloodGroup: patient.bloodGroup,
          address: patient.address,
          emergencyContact: patient.emergencyContact,
        },
        activeToken: activeToday
          ? {
              token: activeToday.token,
              publicToken: activeToday.publicToken,
              status: activeToday.status,
              doctorName: activeToday.doctor?.displayName,
              roomNumber: activeToday.doctor?.roomNumber,
              feeAmount: activeToday.feeAmount,
              paymentStatus: activeToday.paymentStatus,
              isFollowUp: activeToday.isFollowUp,
            }
          : null,
        followUpPasses,
        totalVisits: patient.queueEntries.length,
        history: patient.queueEntries.map((e) => ({
          id: e.id,
          token: e.token,
          publicToken: e.publicToken,
          queueDate: e.queueDate,
          status: e.status,
          visitReason: e.visitReason,
          doctorName: e.doctor?.displayName || 'General OPD',
          roomNumber: e.doctor?.roomNumber || 'Room 1',
          clinicName: e.clinic.name,
          feeAmount: e.feeAmount,
          paymentStatus: e.paymentStatus,
          isFollowUp: e.isFollowUp,
          followUpNote: e.followUpNote,
          diagnosis: e.diagnosis,
          hasPrescription: !!e.prescriptionJson || !!e.diagnosis,
          joinedAt: e.joinedAt,
          completedAt: e.completedAt,
          paymentMethod: e.payment?.provider || 'CASH',
        })),
      },
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});


// 6. Patient Google Sign-In / Firebase Authentication Integration
patientRouter.post('/google-login', async (req, res) => {
  try {
    const { idToken, photoURL } = req.body;
    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified) {
      return res.status(401).json({ success: false, error: 'Google sign-in could not be verified. Please try again.' });
    }
    const email = verified.email;
    const name = verified.name;
    const uid = verified.uid;

    const cleanEmail = String(email).trim().toLowerCase();

    // 1. Search for existing patient records matching this email
    let matchingPatients = await prisma.patient.findMany({
      where: { email: { equals: cleanEmail, mode: 'insensitive' } },
    });

    let primaryPatient = matchingPatients[0];

    // Find queue entries linked to this patient email
    const allQueueEntries = await prisma.queueEntry.findMany({
      where: {
        OR: [
          { patient: { email: { equals: cleanEmail, mode: 'insensitive' } } },
        ],
      },
      orderBy: { joinedAt: 'desc' },
      include: {
        doctor: true,
        service: true,
        clinic: true,
        payment: true,
        patient: true,
      },
    });

    if (!primaryPatient) {
      if (allQueueEntries.length > 0 && allQueueEntries[0].patient) {
        primaryPatient = allQueueEntries[0].patient;
      } else {
        // Attach to first clinic if available
        const firstClinic = await prisma.clinic.findFirst();
        if (firstClinic) {
          primaryPatient = await prisma.patient.create({
            data: {
              name: name || cleanEmail.split('@')[0],
              email: cleanEmail,
              mobile: '',
              tenantId: firstClinic.tenantId,
              emergencyContact: `GOOGLE_UID:${uid || ''}`,
            },
          });
        }
      }
    }

    const patientProfile = primaryPatient || {
      id: `google-${uid || cleanEmail}`,
      name: name || cleanEmail.split('@')[0],
      email: cleanEmail,
      mobile: '',
      photoURL: photoURL || null,
      age: null,
      gender: null,
      bloodGroup: null,
      address: null,
    };

    const today = new Date().toISOString().split('T')[0];
    const activeToday = allQueueEntries.find(
      (e) => e.queueDate === today && (e.status === 'WAITING' || e.status === 'CALLED' || e.status === 'IN_CONSULTATION')
    );

    const followUpPasses: any[] = [];
    const seenDoctors = new Set();
    allQueueEntries.forEach((entry) => {
      if (entry.doctor && !seenDoctors.has(entry.doctorId) && entry.paymentStatus === 'PAID') {
        seenDoctors.add(entry.doctorId);
        const visitDate = new Date(entry.joinedAt);
        const diffDays = Math.floor((new Date().getTime() - visitDate.getTime()) / (1000 * 60 * 60 * 24));
        const clinicWindow = entry.clinic.followUpDays || 15;
        if (diffDays <= clinicWindow) {
          followUpPasses.push({
            doctorName: entry.doctor.displayName,
            specialty: entry.doctor.specialty,
            roomNumber: entry.doctor.roomNumber,
            clinicName: entry.clinic.name,
            clinicSlug: entry.clinic.slug,
            lastVisitDate: entry.queueDate,
            daysRemaining: clinicWindow - diffDays,
          });
        }
      }
    });

    res.json({
      success: true,
      message: 'Google authentication successful',
      sessionToken: patientSessionFor(patientProfile.mobile),
      data: {
        patient: {
          id: patientProfile.id,
          name: patientProfile.name,
          mobile: patientProfile.mobile || '',
          email: cleanEmail,
          photoURL: photoURL || null,
          age: patientProfile.age || null,
          gender: patientProfile.gender || null,
          bloodGroup: patientProfile.bloodGroup || null,
          address: patientProfile.address || null,
        },
        activeToken: activeToday
          ? {
              id: activeToday.id,
              token: activeToday.token,
              publicToken: activeToday.publicToken,
              status: activeToday.status,
              clinicName: activeToday.clinic.name,
              clinicSlug: activeToday.clinic.slug,
              doctorName: activeToday.doctor?.displayName,
              roomNumber: activeToday.doctor?.roomNumber,
              feeAmount: activeToday.feeAmount,
              paymentStatus: activeToday.paymentStatus,
              isFollowUp: activeToday.isFollowUp,
            }
          : null,
        hasVaultPassword: true,
        followUpPasses,
        totalVisits: allQueueEntries.length,
        totalHospitals: Array.from(new Set(allQueueEntries.map((e) => e.clinic.name))).length,
        history: allQueueEntries.map((e) => ({
          id: e.id,
          token: e.token,
          publicToken: e.publicToken,
          queueDate: e.queueDate,
          status: e.status,
          visitReason: e.visitReason,
          doctorName: e.doctor?.displayName || 'General OPD',
          roomNumber: e.doctor?.roomNumber || 'Room 1',
          clinicName: e.clinic.name,
          clinicSlug: e.clinic.slug,
          feeAmount: e.feeAmount,
          paymentStatus: e.paymentStatus,
          isFollowUp: e.isFollowUp,
          followUpNote: e.followUpNote,
          diagnosis: e.diagnosis,
          prescriptionJson: e.prescriptionJson,
          hasPrescription: !!e.prescriptionJson || !!e.diagnosis,
          joinedAt: e.joinedAt,
          completedAt: e.completedAt,
          paymentMethod: e.payment?.provider || 'CASH',
        })),
      },
    });
  } catch (error) {
    (console.error('[patient.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});
