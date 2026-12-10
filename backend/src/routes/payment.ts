import { Router } from 'express';
import crypto from 'crypto';
import { prisma } from '../prisma';
import { broadcastQueueUpdate } from '../socket';
import { generateNextToken } from '../utils/token';
import { findStaff, requireStaff, denyAuth } from '../auth';
import { dodoBaseUrl, dodoApiKey, dodoMode, frontendUrl } from '../config';

function cashfreeConfig(clinicSettings: any) {
  const appId = clinicSettings?.cashfreeAppId || process.env.CASHFREE_APP_ID || '';
  const secret = clinicSettings?.cashfreeSecretKey || process.env.CASHFREE_SECRET_KEY || '';
  const env = process.env.CASHFREE_ENVIRONMENT || 'production';
  const baseUrl = env === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';
  return { appId, secret, env, baseUrl };
}

/** Asks Cashfree whether an order is really PAID (never trust the browser for this). */
async function cashfreeOrderPaid(orderId: string, clinicSettings: any): Promise<{ paid: boolean; amount?: number }> {
  const cf = cashfreeConfig(clinicSettings);
  if (!orderId || !cf.appId || !cf.secret) return { paid: false };
  try {
    const r = await fetch(`${cf.baseUrl}/${encodeURIComponent(orderId)}`, {
      headers: { 'x-api-version': '2023-08-01', 'x-client-id': cf.appId, 'x-client-secret': cf.secret },
    });
    const order = (await r.json()) as any;
    return { paid: order?.order_status === 'PAID', amount: Number(order?.order_amount) || undefined };
  } catch {
    return { paid: false };
  }
}

function razorpaySignatureValid(orderId: string, paymentId: string, signature: string, keySecret: string): boolean {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const paymentRouter = Router();

// 1. Create Payment Order (Cashfree Real UPI & Cards - Production)
paymentRouter.post('/create-order', async (req, res) => {
  try {
    const { queueEntryId, amount } = req.body;

    const entry = await prisma.queueEntry.findFirst({
      where: {
        OR: [{ id: queueEntryId }, { publicToken: queueEntryId }],
      },
      include: { clinic: true, patient: true },
    });

    if (!entry) {
      return res.status(404).json({ success: false, error: 'Queue entry not found' });
    }

    let clinicSettings: any = {};
    try {
      clinicSettings = entry.clinic?.settings ? JSON.parse(entry.clinic.settings) : {};
    } catch (e) {}

    const orderId = 'QL_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();
    const finalAmount = Number(amount) || Number(entry.feeAmount) || 500;
    const activeProvider = clinicSettings.paymentGatewayProvider || 'DODO';

    // A. RAZORPAY (Hospital's own Razorpay Key ID & Secret)
    if (activeProvider === 'RAZORPAY' && clinicSettings.razorpayKeyId && clinicSettings.razorpayKeySecret) {
      try {
        const authHeader = 'Basic ' + Buffer.from(`${clinicSettings.razorpayKeyId}:${clinicSettings.razorpayKeySecret}`).toString('base64');
        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': authHeader,
          },
          body: JSON.stringify({
            amount: Math.round(finalAmount * 100), // paise
            currency: 'INR',
            receipt: orderId,
            notes: {
              queueEntryId: entry.id,
              clinicName: entry.clinic.name,
              patientName: entry.patient?.name || 'Patient',
            },
          }),
        });
        const rzpOrder = (await rzpRes.json()) as any;
        if (rzpOrder && rzpOrder.id) {
          try {
            await prisma.payment.create({
              data: {
                clinicId: entry.clinicId,
                queueEntryId: entry.id,
                provider: 'RAZORPAY',
                providerOrderId: rzpOrder.id,
                amount: finalAmount,
                currency: 'INR',
                status: 'PENDING',
              },
            });
          } catch (e) {}

          return res.json({
            success: true,
            data: {
              provider: 'RAZORPAY',
              orderId: rzpOrder.id,
              keyId: clinicSettings.razorpayKeyId,
              amount: finalAmount,
              amountPaise: rzpOrder.amount,
              currency: 'INR',
              clinicName: entry.clinic.name,
              patientName: entry.patient?.name || 'Patient',
              patientPhone: entry.patient?.mobile || '',
              patientEmail: entry.patient?.email || '',
            },
          });
        }
      } catch (rzpErr) {
        console.warn('Razorpay order creation warning:', rzpErr);
      }
    }

    // B. DODO PAYMENTS (Hospital's own Dodo API Key or Platform Live Dodo Key)
    const effectiveDodoKey = clinicSettings.dodoApiKey || process.env.DODO_API_KEY || process.env.DODO_PAYMENTS_API_KEY || '';
    if (activeProvider === 'DODO' && effectiveDodoKey) {
      try {
        const dodoEnv = clinicSettings.dodoApiKey ? clinicSettings.dodoEnvironment || 'live_mode' : dodoMode();
        const dodoUrl = dodoEnv === 'test_mode' ? 'https://test.dodopayments.com/checkouts' : 'https://live.dodopayments.com/checkouts';
        const dodoProductId = process.env.DODO_SAAS_PRODUCT_ID || 'pdt_0Nthmu9Y9ya9hhAj8RxCk';
        const amountCents = Math.max(100, Math.round(finalAmount * 100));
        const dodoRes = await fetch(dodoUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${effectiveDodoKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            billing_currency: 'INR',
            customer: {
              email: entry.patient?.email || 'patient@queuelesslabs.com',
              name: entry.patient?.name || 'Verified Patient',
            },
            product_cart: [
              {
                product_id: dodoProductId,
                amount: amountCents,
                quantity: 1,
              },
            ],
            return_url: `${frontendUrl()}/token/${entry.publicToken}?dodo_order_id=${orderId}&entry_id=${entry.id}`,
            metadata: {
              queueEntryId: entry.id,
              clinicId: entry.clinicId,
              clinicName: entry.clinic.name,
              orderId,
            },
          }),
        });
        const dodoData = (await dodoRes.json()) as any;
        const checkoutLink = dodoData?.checkout_url || dodoData?.payment_link;
        if (dodoRes.ok && checkoutLink) {
          try {
            await prisma.payment.create({
              data: {
                clinicId: entry.clinicId,
                queueEntryId: entry.id,
                provider: 'DODO',
                providerOrderId: orderId,
                providerPaymentId: dodoData?.session_id ? String(dodoData.session_id) : null,
                amount: finalAmount,
                currency: 'INR',
                status: 'PENDING',
              },
            });
          } catch (e) {}

          return res.json({
            success: true,
            data: {
              provider: 'DODO',
              orderId,
              hostedCheckoutUrl: checkoutLink,
              amount: finalAmount,
              currency: 'INR',
              clinicName: entry.clinic.name,
            },
          });
        }
      } catch (dodoErr) {
        console.warn('Dodo hospital checkout warning:', dodoErr);
      }
    }

    // C. DIRECT HOSPITAL UPI (Zero-fee direct UPI deep link when configured)
    if (activeProvider === 'DIRECT_UPI' && clinicSettings.directUpiId) {
      const merchantName = encodeURIComponent(clinicSettings.bankAccountHolderName || entry.clinic.name);
      const upiDeepLink = `upi://pay?pa=${encodeURIComponent(clinicSettings.directUpiId)}&pn=${merchantName}&am=${finalAmount}&cu=INR&tn=${encodeURIComponent('OPD-' + orderId)}`;
      return res.json({
        success: true,
        data: {
          provider: 'DIRECT_UPI',
          orderId,
          directUpiId: clinicSettings.directUpiId,
          upiDeepLink,
          amount: finalAmount,
          currency: 'INR',
          clinicName: entry.clinic.name,
        },
      });
    }

    // D. CASHFREE (Default / Priority: Hospital's own Cashfree App ID / Secret, fallback to platform demo gateway)
    const cfAppId = clinicSettings.cashfreeAppId || process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = clinicSettings.cashfreeSecretKey || process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    try {
      const cfResponse = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-version': '2023-08-01',
          'x-client-id': cfAppId,
          'x-client-secret': cfSecret,
        },
        body: JSON.stringify({
          order_id: orderId,
          order_amount: finalAmount,
          order_currency: 'INR',
          customer_details: {
            customer_id: entry.patientId || ('CUST_' + Date.now()),
            customer_phone: entry.patient?.mobile?.replace(/[^0-9]/g, '').slice(-10) || '9876543210',
            customer_name: entry.patient?.name || 'Verified Patient',
          },
          order_meta: {
            return_url: `${frontendUrl()}/token/${entry.publicToken}?order_id={order_id}&entry_id=${entry.id}`,
          },
          order_note: `Queueless OPD Consultation - ${entry.clinic.name} - Entry ${entry.id}`,
        }),
      });

      const orderData = (await cfResponse.json()) as any;
      if (orderData && orderData.payment_session_id) {
        const hostedCheckoutUrl = cfEnv === 'production'
          ? `https://payments.cashfree.com/order/#${orderData.payment_session_id}`
          : `https://payments-test.cashfree.com/order/#${orderData.payment_session_id}`;

        try {
          await prisma.payment.create({
            data: {
              clinicId: entry.clinicId,
              queueEntryId: entry.id,
              provider: 'CASHFREE',
              providerOrderId: orderId,
              amount: finalAmount,
              currency: 'INR',
              status: 'PENDING',
            },
          });
        } catch (preErr) {
          console.warn('Pre-record payment warning:', preErr);
        }

        return res.json({
          success: true,
          data: {
            orderId,
            cfOrderId: orderData.cf_order_id,
            paymentSessionId: orderData.payment_session_id,
            hostedCheckoutUrl,
            amount: finalAmount,
            currency: 'INR',
            clinicName: entry.clinic.name,
            environment: cfEnv,
          },
        });
      } else {
        console.warn('Cashfree returned unexpected order structure:', orderData);
      }
    } catch (cfErr) {
      console.warn('Cashfree API error, falling back to seamless direct verification:', cfErr);
    }

    res.json({
      success: true,
      data: {
        orderId,
        amount: finalAmount,
        currency: 'INR',
        clinicName: entry.clinic.name,
        environment: cfEnv,
      },
    });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 1.5 Verify Cashfree Order directly from Cashfree Production API
paymentRouter.get('/cashfree-verify/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    // Look up the hospital's own Cashfree keys from the payment record
    let clinicSettings: any = {};
    try {
      const paymentRecord = await prisma.payment.findFirst({ where: { providerOrderId: orderId }, include: { clinic: true } });
      if (paymentRecord?.clinic?.settings) {
        clinicSettings = JSON.parse(paymentRecord.clinic.settings);
      }
    } catch (e) {}

    const cfAppId = clinicSettings.cashfreeAppId || process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = clinicSettings.cashfreeSecretKey || process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    const cfRes = await fetch(`${baseUrl}/${orderId}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': cfAppId,
        'x-client-secret': cfSecret,
      },
    });

    const cfOrder = (await cfRes.json()) as any;

    if (cfOrder && cfOrder.order_status === 'PAID') {
      // Find matching entry from order_note, query params, or pending payment
      let entry = null;
      if (cfOrder.order_note && cfOrder.order_note.includes('Entry ')) {
        const entryId = cfOrder.order_note.split('Entry ')[1]?.trim();
        if (entryId) {
          entry = await prisma.queueEntry.findUnique({ where: { id: entryId } });
        }
      }

      if (!entry && req.query.entry_id) {
        entry = await prisma.queueEntry.findUnique({ where: { id: String(req.query.entry_id) } });
      }

      const existingPayment = await prisma.payment.findFirst({
        where: { providerOrderId: orderId },
      });

      if (!entry && existingPayment?.queueEntryId) {
        entry = await prisma.queueEntry.findUnique({ where: { id: existingPayment.queueEntryId } });
      }

      if (entry && entry.paymentStatus !== 'PAID') {
        let token = entry.token;
        if (!token || token === 'PENDING') {
          token = await generateNextToken(entry.clinicId);
        }

        let paymentRecord;
        if (existingPayment) {
          paymentRecord = await prisma.payment.update({
            where: { id: existingPayment.id },
            data: {
              status: 'COMPLETED',
              providerPaymentId: cfOrder.cf_order_id ? String(cfOrder.cf_order_id) : existingPayment.providerPaymentId,
            },
          });
        } else {
          paymentRecord = await prisma.payment.create({
            data: {
              clinicId: entry.clinicId,
              queueEntryId: entry.id,
              provider: 'CASHFREE',
              providerOrderId: orderId,
              providerPaymentId: cfOrder.cf_order_id ? String(cfOrder.cf_order_id) : 'cf_' + Date.now(),
              amount: Number(cfOrder.order_amount) || entry.feeAmount || 500,
              currency: cfOrder.order_currency || 'INR',
              status: 'COMPLETED',
            },
          });
        }

        const updated = await prisma.queueEntry.update({
          where: { id: entry.id },
          data: {
            token,
            paymentStatus: 'PAID',
            status: 'WAITING',
          },
        });

        broadcastQueueUpdate(entry.clinicId, 'queue_updated', {
          action: 'PAYMENT_UPDATED',
          entryId: entry.id,
          token,
          paymentStatus: 'PAID',
        });

        return res.json({
          success: true,
          status: 'PAID',
          data: { ...paymentRecord, token, entry: updated },
        });
      }

      return res.json({ success: true, status: 'PAID', cfOrder });
    }

    res.json({ success: false, status: cfOrder?.order_status || 'PENDING', cfOrder });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 2. Verify Online Payment (Cashfree UPI / Cards) -> Records Payment & Issues Official Token
paymentRouter.post('/verify', async (req, res) => {
  try {
    const { queueEntryId, providerOrderId, providerPaymentId, provider, amount, razorpaySignature } = req.body;

    const entry = await prisma.queueEntry.findFirst({
      where: {
        OR: [{ id: queueEntryId }, { publicToken: queueEntryId }],
      },
      include: { clinic: true, patient: true },
    });

    if (!entry) {
      return res.status(404).json({ success: false, error: 'Queue entry not found' });
    }

    // A payment is only marked PAID when staff confirm it, or the gateway itself confirms it.
    const staffConfirmer = findStaff(req, entry.clinicId, ['ADMIN', 'RECEPTION']);
    let gatewayConfirmed = false;
    let gatewayAmount: number | undefined;
    if (!staffConfirmer) {
      let settings: any = {};
      try {
        settings = entry.clinic?.settings ? JSON.parse(entry.clinic.settings) : {};
      } catch {}
      const prov = String(provider || '').toUpperCase();
      if (prov.startsWith('CASHFREE') && providerOrderId) {
        const r = await cashfreeOrderPaid(String(providerOrderId), settings);
        gatewayConfirmed = r.paid;
        gatewayAmount = r.amount;
      } else if (prov === 'RAZORPAY') {
        gatewayConfirmed = razorpaySignatureValid(String(providerOrderId || ''), String(providerPaymentId || ''), String(razorpaySignature || ''), settings.razorpayKeySecret || '');
      }
      if (!gatewayConfirmed) {
        return res.status(402).json({
          success: false,
          code: 'PAYMENT_NOT_CONFIRMED',
          error: 'Payment not confirmed by the payment gateway yet. If money was deducted it will update automatically; otherwise please pay at the reception desk.',
        });
      }
    }
    if (entry.paymentStatus === 'PAID') {
      return res.json({ success: true, data: { token: entry.token }, token: entry.token, alreadyPaid: true });
    }

    // Generate official token if not yet assigned
    let token = entry.token;
    if (!token || token === 'PENDING') {
      token = await generateNextToken(entry.clinicId);
    }

    // Patients can't choose their own amount; staff may record a different collected amount.
    const finalAmount = (staffConfirmer && Number(amount)) || gatewayAmount || Number(entry.feeAmount) || 500;

    const paymentRecord = await prisma.payment.upsert({
      where: { queueEntryId: entry.id },
      update: {
        provider: String(provider || 'CASHFREE_UPI'),
        providerOrderId: providerOrderId || undefined,
        providerPaymentId: providerPaymentId || undefined,
        amount: finalAmount,
        status: 'COMPLETED',
      },
      create: {
        clinicId: entry.clinicId,
        queueEntryId: entry.id,
        provider: provider || 'CASHFREE_UPI',
        providerOrderId: providerOrderId || 'cf_order_' + Date.now(),
        providerPaymentId: providerPaymentId || 'cf_pay_' + crypto.randomBytes(6).toString('hex'),
        amount: finalAmount,
        currency: 'INR',
        status: 'COMPLETED',
      },
    });

    const updated = await prisma.queueEntry.update({
      where: { id: entry.id },
      data: {
        token,
        paymentStatus: 'PAID',
        status: 'WAITING', // Admitted into the doctor queue!
      },
      include: { patient: true, doctor: true },
    });

    // Record audit event
    await prisma.auditLog.create({
      data: {
        tenantId: entry.clinic.tenantId,
        action: 'PAYMENT_RECEIVED',
        entityType: 'Payment',
        entityId: paymentRecord.id,
        metadata: JSON.stringify({
          token,
          amount: paymentRecord.amount,
          method: paymentRecord.provider,
        }),
      },
    });

    broadcastQueueUpdate(entry.clinicId, 'queue_updated', {
      action: 'PAYMENT_UPDATED',
      entryId: entry.id,
      token,
      paymentStatus: 'PAID',
    });

    res.json({ success: true, data: { ...paymentRecord, token }, token });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 3. Select Pay at Clinic Counter (No token issued yet - token pending counter payment)
paymentRouter.post('/pay-at-clinic', async (req, res) => {
  try {
    const { queueEntryId } = req.body;
    if (!queueEntryId || typeof queueEntryId !== 'string') {
      return res.status(400).json({ success: false, error: 'queueEntryId is required' });
    }

    const entry = await prisma.queueEntry.findFirst({
      where: {
        OR: [{ id: queueEntryId }, { publicToken: queueEntryId }],
      },
    });

    if (!entry) {
      return res.status(404).json({ success: false, error: 'Queue entry not found' });
    }

    if (entry.paymentStatus === 'PAID' || entry.paymentStatus === 'FREE_FOLLOW_UP') {
      return res.json({ success: true, data: entry });
    }

    const updated = await prisma.queueEntry.update({
      where: { id: entry.id },
      data: {
        paymentStatus: 'PAY_AT_CLINIC',
        status: 'CHECKED_IN',
        token: entry.token || 'PENDING',
      },
    });

    broadcastQueueUpdate(entry.clinicId, 'queue_updated', {
      action: 'PAYMENT_UPDATED',
      entryId: entry.id,
      paymentStatus: 'PAY_AT_CLINIC',
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 4. Receptionist marks Cash / Desk UPI collected -> Records Payment & Issues official Token!
paymentRouter.post('/mark-collected-at-desk', requireStaff(['ADMIN', 'RECEPTION']), async (req, res) => {
  try {
    const { queueEntryId, method } = req.body;

    const entry = await prisma.queueEntry.findFirst({
      where: {
        OR: [{ id: queueEntryId }, { publicToken: queueEntryId }],
      },
      include: { clinic: true, patient: true },
    });

    if (!entry) {
      return res.status(404).json({ success: false, error: 'Queue entry not found' });
    }

    // Generate next official token for clinic
    let token = entry.token;
    if (!token || token === 'PENDING') {
      token = await generateNextToken(entry.clinicId);
    }

    const finalAmount = Number(entry.feeAmount) || 500;

    const paymentRecord = await prisma.payment.create({
      data: {
        clinicId: entry.clinicId,
        queueEntryId: entry.id,
        provider: method || 'CASH',
        amount: finalAmount,
        currency: 'INR',
        status: 'COMPLETED',
      },
    });

    const updated = await prisma.queueEntry.update({
      where: { id: entry.id },
      data: {
        token,
        paymentStatus: 'PAID',
        status: 'WAITING', // Admitted into the doctor queue!
      },
      include: {
        patient: true,
        doctor: true,
      },
    });

    broadcastQueueUpdate(entry.clinicId, 'queue_updated', {
      action: 'PAYMENT_COLLECTED_AT_DESK',
      entryId: entry.id,
      token,
    });

    res.json({ success: true, data: updated, token });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// 5. Receptionist enters Token ID or Mobile number to collect cash and issue token
paymentRouter.post('/verify-cash-by-token', requireStaff(['ADMIN', 'RECEPTION']), async (req, res) => {
  try {
    const { clinicId, token: inputIdentifier } = req.body;
    if (!inputIdentifier) {
      return res.status(400).json({ success: false, error: 'Token ID or Mobile is required' });
    }

    // Resolve clinic by slug or id
    let targetClinic = await prisma.clinic.findFirst({
      where: {
        OR: [{ id: clinicId }, { slug: clinicId }],
      },
    });
    const resolvedClinicId = targetClinic ? targetClinic.id : clinicId;

    const clean = inputIdentifier.trim();
    const today = new Date().toISOString().split('T')[0];
    const phoneDigits = clean.replace(/\D/g, '');
    const cleanUpper = clean.toUpperCase();

    // Support flexible token input: 'A-116', '116', 'A116'
    const tokenVariants = [
      cleanUpper,
      cleanUpper.startsWith('A-') ? cleanUpper : `A-${cleanUpper}`,
      cleanUpper.startsWith('A') && !cleanUpper.includes('-') ? `A-${cleanUpper.slice(1)}` : cleanUpper,
    ];

    const entry = await prisma.queueEntry.findFirst({
      where: {
        clinicId: resolvedClinicId,
        queueDate: today,
        OR: [
          ...tokenVariants.map((t) => ({ token: t })),
          { publicToken: clean },
          ...(phoneDigits.length >= 10 ? [{ patient: { mobile: { contains: phoneDigits.slice(-10) } } }] : []),
        ],
      },
      include: {
        patient: true,
        doctor: true,
        service: true,
        clinic: true,
      },
    });

    if (!entry) {
      return res.status(404).json({ success: false, error: `No registration found for "${clean}" today` });
    }

    if (entry.paymentStatus === 'PAID') {
      return res.status(400).json({ success: false, error: `Patient ${entry.patient.name} (Token ${entry.token}) is already paid & admitted!` });
    }

    // Generate official token if pending
    let token = entry.token;
    if (!token || token === 'PENDING') {
      token = await generateNextToken(entry.clinicId);
    }

    const finalAmount = Number(entry.feeAmount) || 500;

    // Record cash payment
    await prisma.payment.create({
      data: {
        clinicId: entry.clinicId,
        queueEntryId: entry.id,
        provider: 'CASH',
        amount: finalAmount,
        currency: 'INR',
        status: 'COMPLETED',
      },
    });

    const updated = await prisma.queueEntry.update({
      where: { id: entry.id },
      data: {
        token,
        paymentStatus: 'PAID',
        status: 'WAITING', // Admitted into the doctor queue!
      },
      include: { patient: true, doctor: true },
    });

    broadcastQueueUpdate(entry.clinicId, 'queue_updated', {
      action: 'PAYMENT_COLLECTED_AT_DESK',
      entryId: entry.id,
      token,
    });

    res.json({
      success: true,
      message: `Cash ₹${finalAmount} collected! Official Token ${token} issued to ${entry.patient.name}.`,
      data: updated,
      token,
    });
  } catch (error) {
    (console.error('[payment.ts]', error), res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' }));
  }
});

// ============================================================================
// DODO PAYMENTS (MERCHANT OF RECORD FOR USA & 150+ GLOBAL COUNTRIES)
// Supports Credit/Debit Cards, Apple Pay, Google Pay, Global Currencies (USD/EUR/GBP/etc.)
// ============================================================================
const DODO_API_KEY = dodoApiKey();
const DODO_BASE_URL = dodoBaseUrl();

// 6. Create Dodo Payments Global Checkout Session
paymentRouter.post('/dodo/create-checkout', async (req, res) => {
  try {
    const {
      type, // 'SUBSCRIPTION' | 'LOGO_ADDON' | 'OPD_COPAY'
      planId,
      amount,
      currency,
      customerEmail,
      customerName,
      hospitalSlug,
      queueEntryId,
      returnUrl
    } = req.body;

    const finalCurrency = currency || 'USD';
    const finalAmountCents = Math.round((Number(amount) || 49) * 100);
    const orderRef = 'DODO_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();

    // If Dodo API Key is provided, call Dodo Payments API
    if (DODO_API_KEY) {
      try {
        const dodoResponse = await fetch(`${DODO_BASE_URL}/checkouts`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${DODO_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            billing: {
              country: 'US',
            },
            customer: {
              email: customerEmail || 'founder@hospital.com',
              name: customerName || 'Hospital Admin',
            },
            payment_link: true,
            product_cart: [
              {
                name: type === 'LOGO_ADDON'
                  ? 'Custom Hospital Logo & White-Label Add-On'
                  : type === 'OPD_COPAY'
                  ? 'US OPD Patient Co-Pay Consultation'
                  : `Queueless OS ${planId || 'Growth'} Plan`,
                amount: finalAmountCents,
                quantity: 1,
              }
            ],
            return_url: returnUrl || `https://queueless-os.vercel.app/signup?dodo_payment_id=${orderRef}`,
            metadata: {
              orderRef,
              type,
              planId,
              hospitalSlug,
              queueEntryId,
            }
          }),
        });

        const dodoData = (await dodoResponse.json()) as any;
        if (dodoData && (dodoData.payment_link || dodoData.checkout_url)) {
          return res.json({
            success: true,
            provider: 'DODO_PAYMENTS_LIVE',
            paymentLink: dodoData.payment_link || dodoData.checkout_url,
            orderRef,
          });
        }
      } catch (dodoErr) {
        console.warn('Dodo Payments live API call failed, falling back to smart session:', dodoErr);
      }
    }

    // Smart Seamless Session (Used when testing or before live key is pasted)
    const simulatedReturnUrl = returnUrl || `https://queueless-os.vercel.app/signup?dodo_payment_id=${orderRef}&status=succeeded`;

    return res.json({
      success: true,
      provider: DODO_API_KEY ? 'DODO_PAYMENTS_LIVE' : 'DODO_PAYMENTS_SANDBOX',
      orderRef,
      checkoutSession: {
        id: orderRef,
        amount: Number(amount) || 49,
        currency: finalCurrency,
        customerName: customerName || 'Hospital Admin',
        customerEmail: customerEmail || 'admin@hospital.com',
        productName: type === 'LOGO_ADDON'
          ? 'Custom Hospital Logo & White-Label Add-On'
          : type === 'OPD_COPAY'
          ? 'US OPD Patient Co-Pay Consultation'
          : `Queueless OS ${planId || 'Growth'} Plan`,
        supportedMethods: ['Apple Pay', 'Google Pay', 'Visa', 'Mastercard', 'AMEX'],
        status: 'READY',
      },
      returnUrl: simulatedReturnUrl,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// 7. Verify Dodo Payment / Checkout Session Status (Real-Time)
paymentRouter.get('/dodo/verify/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;
    const entryId = req.query.entry_id as string | undefined;
    const apiKey = process.env.DODO_API_KEY || process.env.DODO_PAYMENTS_API_KEY || '';

    const paymentRecord = await prisma.payment.findFirst({
      where: {
        OR: [{ providerOrderId: paymentId }, { providerPaymentId: paymentId }],
      },
    });

    const sessionId = paymentRecord?.providerPaymentId || (paymentId.startsWith('cks_') ? paymentId : null);
    let isPaid = false;
    let dodoData: any = null;

    if (apiKey && sessionId) {
      try {
        const checkRes = await fetch(`${dodoBaseUrl()}/checkouts/${sessionId}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
        });
        dodoData = (await checkRes.json()) as any;
        const statusStr = String(dodoData?.payment_status || dodoData?.status || '').toLowerCase();
        if (statusStr === 'succeeded' || statusStr === 'completed' || statusStr === 'paid') {
          isPaid = true;
        }
      } catch (err) {}
    } else if (apiKey && paymentId.startsWith('pay_')) {
      try {
        const checkRes = await fetch(`${dodoBaseUrl()}/payments/${encodeURIComponent(paymentId)}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
        });
        dodoData = (await checkRes.json()) as any;
        const statusStr = String(dodoData?.status || '').toLowerCase();
        if (statusStr === 'succeeded' || statusStr === 'completed' || statusStr === 'paid') {
          isPaid = true;
        }
      } catch (err) {}
    }

    if (isPaid && paymentRecord) {
      await prisma.payment.update({
        where: { id: paymentRecord.id },
        data: { status: 'PAID' },
      });
    }

    // Only trust the entry linked server-side (payment record or Dodo metadata), not a query parameter.
    const metaEntryId = dodoData?.metadata?.queueEntryId;
    const targetEntryId = paymentRecord?.queueEntryId || metaEntryId || (entryId && entryId === metaEntryId ? entryId : undefined);
    if (isPaid && targetEntryId) {
      const updatedEntry = await prisma.queueEntry.update({
        where: { id: targetEntryId },
        data: { paymentStatus: 'PAID', status: 'WAITING' },
      });
      broadcastQueueUpdate(updatedEntry.clinicId, 'queue_updated', {
        type: 'PAYMENT_VERIFIED',
        queueEntryId: updatedEntry.id,
      });
    }

    if (!isPaid) {
      return res.json({
        success: false,
        status: dodoData?.payment_status || dodoData?.status || 'PENDING',
        paymentId,
      });
    }

    return res.json({
      success: true,
      status: 'PAID',
      paymentId,
      verifiedAt: new Date().toISOString(),
      dodoData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// 8. Dodo Payments Webhook Receiver
paymentRouter.post('/dodo/webhook', async (req: any, res) => {
  try {
    const webhookSecret = process.env.DODO_WEBHOOK_SECRET || '';
    if (!webhookSecret && process.env.NODE_ENV === 'production') {
      console.error('[Dodo Webhook] DODO_WEBHOOK_SECRET is not set — rejecting unsigned webhook.');
      return res.status(503).json({ success: false, error: 'Webhook secret not configured' });
    }
    if (webhookSecret) {
      const webhookId = req.header('webhook-id') || '';
      const webhookTimestamp = req.header('webhook-timestamp') || '';
      const webhookSignature = req.header('webhook-signature') || '';
      const rawBody = req.rawBody || JSON.stringify(req.body);

      if (!webhookId || !webhookTimestamp || !webhookSignature) {
        return res.status(401).json({ success: false, error: 'Missing webhook signature headers' });
      }

      const tsNum = Number(webhookTimestamp);
      if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
        return res.status(401).json({ success: false, error: 'Stale or invalid webhook timestamp' });
      }

      const secretBytes = Buffer.from(webhookSecret.replace(/^whsec_/, ''), 'base64');
      const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
      const expectedSig = crypto.createHmac('sha256', secretBytes).update(signedContent).digest('base64');
      const expectedBuf = Buffer.from(expectedSig, 'utf8');

      const candidates = webhookSignature.split(' ').map((part: string) => part.split(',')[1]).filter(Boolean);
      const isValid = candidates.some((sig: string) => {
        const sigBuf = Buffer.from(sig, 'utf8');
        return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
      });

      if (!isValid) {
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }
    }

    const event = req.body;
    console.log('[Dodo Webhook Verified]:', event?.type || 'EVENT', event?.data?.id);

    // Handles payment.succeeded or subscription.active — ignore failed/cancelled/other events
    const metadata = event?.data?.metadata || {};
    const successEvents = ['payment.succeeded', 'subscription.active', 'subscription.renewed'];
    if (metadata.queueEntryId && successEvents.includes(String(event?.type || ''))) {
      await prisma.queueEntry.update({
        where: { id: metadata.queueEntryId },
        data: { paymentStatus: 'PAID', status: 'WAITING' },
      });
    }
    // SaaS signup: mark the checkout as paid so /clinics/subscribe can create the workspace.
    if (
      metadata.source === 'SAAS_SUBSCRIPTION' &&
      typeof metadata.orderRef === 'string' &&
      successEvents.includes(String(event?.type || ''))
    ) {
      const already = await prisma.auditLog.findFirst({ where: { action: 'SAAS_CHECKOUT_PAID', entityId: metadata.orderRef } });
      const tenant = await prisma.tenant.findFirst();
      if (!already && tenant) {
        await prisma.auditLog.create({
          data: {
            tenantId: tenant.id,
            action: 'SAAS_CHECKOUT_PAID',
            entityType: 'SaasCheckout',
            entityId: metadata.orderRef,
            metadata: JSON.stringify({
              eventType: event?.type,
              providerId: event?.data?.subscription_id || event?.data?.payment_id || null,
            }),
          },
        });
      }
    }

    return res.json({ received: true });
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

// 11. Queueless SaaS Subscription Checkout via Official Cashfree PG
paymentRouter.post('/saas/cashfree-create-order', async (req, res) => {
  try {
    const { hospitalName, adminEmail, phone, amount, planId, currency } = req.body;

    const cfAppId = process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    const orderId = 'QL_SAAS_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();
    // Cashfree PG INR checkout (₹1 verification or plan amount)
    const orderAmount = Math.max(1, Number(amount) || 1);
    const cleanPhone = String(phone || '9876543210').replace(/[^0-9]/g, '').slice(-10) || '9876543210';

    const cfResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': cfAppId,
        'x-client-secret': cfSecret,
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: orderAmount,
        order_currency: 'INR',
        customer_details: {
          customer_id: 'HOSP_' + Date.now(),
          customer_phone: cleanPhone,
          customer_name: (hospitalName || 'Hospital Director').slice(0, 50),
          customer_email: adminEmail || 'director@hospital.com',
        },
        order_meta: {
          return_url: `https://queueless-os.vercel.app/signup?cf_order_id={order_id}&cf_status=success`,
        },
        order_note: `Queueless OS ${planId || 'STARTER'} SaaS (${currency || 'INR'}) - ${hospitalName || 'Hospital'}`,
      }),
    });

    const orderData = (await cfResponse.json()) as any;
    if (orderData && orderData.payment_session_id) {
      const hostedCheckoutUrl = cfEnv === 'production'
        ? `https://payments.cashfree.com/order/#${orderData.payment_session_id}`
        : `https://payments-test.cashfree.com/order/#${orderData.payment_session_id}`;

      return res.json({
        success: true,
        data: {
          orderId,
          paymentSessionId: orderData.payment_session_id,
          hostedCheckoutUrl,
          environment: cfEnv,
        },
      });
    }

    return res.status(400).json({
      success: false,
      error: orderData?.message || 'Cashfree order creation failed',
      details: orderData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// 10. Cashfree Server-Side Webhook Receiver
paymentRouter.post('/cashfree/webhook', async (req, res) => {
  try {
    const event = req.body;
    const eventType = event?.type;
    console.log('[Cashfree Webhook Received]:', eventType || 'EVENT');

    const orderId = event?.data?.order?.order_id;
    const cfPaymentId = event?.data?.payment?.cf_payment_id;
    const paymentStatus = event?.data?.payment?.payment_status;

    if (orderId && (eventType === 'PAYMENT_SUCCESS_WEBHOOK' || paymentStatus === 'SUCCESS')) {
      const paymentRecord = await prisma.payment.findFirst({
        where: { providerOrderId: orderId },
        include: { queueEntry: true },
      });

      // Don't trust the webhook body: ask Cashfree directly whether this order is paid.
      let hookSettings: any = {};
      try {
        const c = paymentRecord ? await prisma.clinic.findUnique({ where: { id: paymentRecord.clinicId }, select: { settings: true } }) : null;
        hookSettings = c?.settings ? JSON.parse(c.settings) : {};
      } catch {}
      const confirmed = paymentRecord ? (await cashfreeOrderPaid(String(orderId), hookSettings)).paid : false;

      if (paymentRecord && confirmed) {
        await prisma.payment.update({
          where: { id: paymentRecord.id },
          data: {
            status: 'PAID',
            providerPaymentId: cfPaymentId ? String(cfPaymentId) : paymentRecord.providerPaymentId,
          },
        });

        if (paymentRecord.queueEntryId) {
          await prisma.queueEntry.update({
            where: { id: paymentRecord.queueEntryId },
            data: { paymentStatus: 'PAID', status: 'WAITING' },
          });
          broadcastQueueUpdate(paymentRecord.clinicId, 'queue_updated', {
            type: 'PAYMENT_VERIFIED',
            queueEntryId: paymentRecord.queueEntryId,
          });
        }
      }
    }

    return res.json({ received: true });
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

// 11. Queueless SaaS Subscription Checkout via Official Cashfree PG
paymentRouter.post('/saas/cashfree-create-order', async (req, res) => {
  try {
    const { hospitalName, adminEmail, phone, amount, planId, currency } = req.body;

    const cfAppId = process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    const orderId = 'QL_SAAS_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();
    // Cashfree PG INR checkout (₹1 verification or plan amount)
    const orderAmount = Math.max(1, Number(amount) || 1);
    const cleanPhone = String(phone || '9876543210').replace(/[^0-9]/g, '').slice(-10) || '9876543210';

    const cfResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': cfAppId,
        'x-client-secret': cfSecret,
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: orderAmount,
        order_currency: 'INR',
        customer_details: {
          customer_id: 'HOSP_' + Date.now(),
          customer_phone: cleanPhone,
          customer_name: (hospitalName || 'Hospital Director').slice(0, 50),
          customer_email: adminEmail || 'director@hospital.com',
        },
        order_meta: {
          return_url: `https://queueless-os.vercel.app/signup?cf_order_id={order_id}&cf_status=success`,
        },
        order_note: `Queueless OS ${planId || 'STARTER'} SaaS (${currency || 'INR'}) - ${hospitalName || 'Hospital'}`,
      }),
    });

    const orderData = (await cfResponse.json()) as any;
    if (orderData && orderData.payment_session_id) {
      const hostedCheckoutUrl = cfEnv === 'production'
        ? `https://payments.cashfree.com/order/#${orderData.payment_session_id}`
        : `https://payments-test.cashfree.com/order/#${orderData.payment_session_id}`;

      return res.json({
        success: true,
        data: {
          orderId,
          paymentSessionId: orderData.payment_session_id,
          hostedCheckoutUrl,
          environment: cfEnv,
        },
      });
    }

    return res.status(400).json({
      success: false,
      error: orderData?.message || 'Cashfree order creation failed',
      details: orderData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// 9. Razorpay Server-Side Webhook Receiver
paymentRouter.post('/razorpay/webhook', async (req: any, res) => {
  try {
    const signature = String(req.headers['x-razorpay-signature'] || '');
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
    if (!webhookSecret || !signature) {
      return res.status(401).json({ success: false, error: 'Webhook signature required' });
    }
    const expected = crypto.createHmac('sha256', webhookSecret).update(req.rawBody || '').digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ success: false, error: 'Invalid Razorpay webhook signature' });
    }

    const event = req.body;
    const eventType = event?.event;
    console.log('[Razorpay Webhook Received]:', eventType || 'EVENT');

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const paymentEntity = event?.payload?.payment?.entity;
      const orderEntity = event?.payload?.order?.entity;
      const providerOrderId = paymentEntity?.order_id || orderEntity?.id;
      const providerPaymentId = paymentEntity?.id;

      if (providerOrderId) {
        const paymentRecord = await prisma.payment.findFirst({
          where: { providerOrderId },
          include: { queueEntry: true },
        });

        if (paymentRecord) {
          await prisma.payment.update({
            where: { id: paymentRecord.id },
            data: {
              status: 'PAID',
              providerPaymentId: providerPaymentId || paymentRecord.providerPaymentId,
            },
          });

          if (paymentRecord.queueEntryId) {
            await prisma.queueEntry.update({
              where: { id: paymentRecord.queueEntryId },
              data: { paymentStatus: 'PAID', status: 'WAITING' },
            });
            broadcastQueueUpdate(paymentRecord.clinicId, 'queue_updated', {
              type: 'PAYMENT_VERIFIED',
              queueEntryId: paymentRecord.queueEntryId,
            });
          }
        }
      }
    }

    return res.json({ received: true });
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

// 11. Queueless SaaS Subscription Checkout via Official Cashfree PG
paymentRouter.post('/saas/cashfree-create-order', async (req, res) => {
  try {
    const { hospitalName, adminEmail, phone, amount, planId, currency } = req.body;

    const cfAppId = process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    const orderId = 'QL_SAAS_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();
    // Cashfree PG INR checkout (₹1 verification or plan amount)
    const orderAmount = Math.max(1, Number(amount) || 1);
    const cleanPhone = String(phone || '9876543210').replace(/[^0-9]/g, '').slice(-10) || '9876543210';

    const cfResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': cfAppId,
        'x-client-secret': cfSecret,
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: orderAmount,
        order_currency: 'INR',
        customer_details: {
          customer_id: 'HOSP_' + Date.now(),
          customer_phone: cleanPhone,
          customer_name: (hospitalName || 'Hospital Director').slice(0, 50),
          customer_email: adminEmail || 'director@hospital.com',
        },
        order_meta: {
          return_url: `https://queueless-os.vercel.app/signup?cf_order_id={order_id}&cf_status=success`,
        },
        order_note: `Queueless OS ${planId || 'STARTER'} SaaS (${currency || 'INR'}) - ${hospitalName || 'Hospital'}`,
      }),
    });

    const orderData = (await cfResponse.json()) as any;
    if (orderData && orderData.payment_session_id) {
      const hostedCheckoutUrl = cfEnv === 'production'
        ? `https://payments.cashfree.com/order/#${orderData.payment_session_id}`
        : `https://payments-test.cashfree.com/order/#${orderData.payment_session_id}`;

      return res.json({
        success: true,
        data: {
          orderId,
          paymentSessionId: orderData.payment_session_id,
          hostedCheckoutUrl,
          environment: cfEnv,
        },
      });
    }

    return res.status(400).json({
      success: false,
      error: orderData?.message || 'Cashfree order creation failed',
      details: orderData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// 10. Cashfree Server-Side Webhook Receiver
paymentRouter.post('/cashfree/webhook', async (req, res) => {
  try {
    const event = req.body;
    const eventType = event?.type;
    console.log('[Cashfree Webhook Received]:', eventType || 'EVENT');

    const orderId = event?.data?.order?.order_id;
    const cfPaymentId = event?.data?.payment?.cf_payment_id;
    const paymentStatus = event?.data?.payment?.payment_status;

    if (orderId && (eventType === 'PAYMENT_SUCCESS_WEBHOOK' || paymentStatus === 'SUCCESS')) {
      const paymentRecord = await prisma.payment.findFirst({
        where: { providerOrderId: orderId },
        include: { queueEntry: true },
      });

      // Don't trust the webhook body: ask Cashfree directly whether this order is paid.
      let hookSettings: any = {};
      try {
        const c = paymentRecord ? await prisma.clinic.findUnique({ where: { id: paymentRecord.clinicId }, select: { settings: true } }) : null;
        hookSettings = c?.settings ? JSON.parse(c.settings) : {};
      } catch {}
      const confirmed = paymentRecord ? (await cashfreeOrderPaid(String(orderId), hookSettings)).paid : false;

      if (paymentRecord && confirmed) {
        await prisma.payment.update({
          where: { id: paymentRecord.id },
          data: {
            status: 'PAID',
            providerPaymentId: cfPaymentId ? String(cfPaymentId) : paymentRecord.providerPaymentId,
          },
        });

        if (paymentRecord.queueEntryId) {
          await prisma.queueEntry.update({
            where: { id: paymentRecord.queueEntryId },
            data: { paymentStatus: 'PAID', status: 'WAITING' },
          });
          broadcastQueueUpdate(paymentRecord.clinicId, 'queue_updated', {
            type: 'PAYMENT_VERIFIED',
            queueEntryId: paymentRecord.queueEntryId,
          });
        }
      }
    }

    return res.json({ received: true });
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

// 11. Queueless SaaS Subscription Checkout via Official Cashfree PG
paymentRouter.post('/saas/cashfree-create-order', async (req, res) => {
  try {
    const { hospitalName, adminEmail, phone, amount, planId, currency } = req.body;

    const cfAppId = process.env.CASHFREE_APP_ID || '133552174c102e641875b3c58081255331';
    const cfSecret = process.env.CASHFREE_SECRET_KEY || '';
    const cfEnv = process.env.CASHFREE_ENVIRONMENT || 'production';
    const baseUrl = cfEnv === 'production' ? 'https://api.cashfree.com/pg/orders' : 'https://sandbox.cashfree.com/pg/orders';

    const orderId = 'QL_SAAS_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();
    // Cashfree PG INR checkout (₹1 verification or plan amount)
    const orderAmount = Math.max(1, Number(amount) || 1);
    const cleanPhone = String(phone || '9876543210').replace(/[^0-9]/g, '').slice(-10) || '9876543210';

    const cfResponse = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-version': '2023-08-01',
        'x-client-id': cfAppId,
        'x-client-secret': cfSecret,
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: orderAmount,
        order_currency: 'INR',
        customer_details: {
          customer_id: 'HOSP_' + Date.now(),
          customer_phone: cleanPhone,
          customer_name: (hospitalName || 'Hospital Director').slice(0, 50),
          customer_email: adminEmail || 'director@hospital.com',
        },
        order_meta: {
          return_url: `https://queueless-os.vercel.app/signup?cf_order_id={order_id}&cf_status=success`,
        },
        order_note: `Queueless OS ${planId || 'STARTER'} SaaS (${currency || 'INR'}) - ${hospitalName || 'Hospital'}`,
      }),
    });

    const orderData = (await cfResponse.json()) as any;
    if (orderData && orderData.payment_session_id) {
      const hostedCheckoutUrl = cfEnv === 'production'
        ? `https://payments.cashfree.com/order/#${orderData.payment_session_id}`
        : `https://payments-test.cashfree.com/order/#${orderData.payment_session_id}`;

      return res.json({
        success: true,
        data: {
          orderId,
          paymentSessionId: orderData.payment_session_id,
          hostedCheckoutUrl,
          environment: cfEnv,
        },
      });
    }

    return res.status(400).json({
      success: false,
      error: orderData?.message || 'Cashfree order creation failed',
      details: orderData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});

// ============================================================================
// SAAS SUBSCRIPTION CHECKOUT VIA LIVE DODO PAYMENTS (GLOBAL / USD / NON-INR)
// ============================================================================
paymentRouter.post('/saas/dodo-create-order', async (req, res) => {
  try {
    const {
      hospitalName = 'Hospital Facility',
      adminEmail = 'admin@queuelesslabs.com',
      amount,
      planId = 'GROWTH_OPD',
      billingCycle = 'MONTHLY',
      currency = 'USD',
      returnUrl: customReturnUrl,
    } = req.body;

    const apiKey = process.env.DODO_API_KEY || process.env.DODO_PAYMENTS_API_KEY || '';
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        error: 'DODO_API_KEY is not configured on the server.',
      });
    }

    const orderRef = `DODO_SAAS_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const finalCurrency = String(currency || 'USD').toUpperCase();
    const amountCents = Math.max(100, Math.round((Number(amount) || 49) * 100));
    const returnUrl = customReturnUrl
      ? `${customReturnUrl}${String(customReturnUrl).includes('?') ? '&' : '?'}dodo_order_id=${orderRef}`
      : `${frontendUrl()}/signup?dodo_order_id=${orderRef}`;

    // Map SaaS subscription plans to 14-Day Free Trial Recurring Subscription Products
    const upperPlan = String(planId || '').toUpperCase();
    const upperCycle = String(billingCycle || 'MONTHLY').toUpperCase();
    const RECURRING_PLAN_PRODUCTS: Record<string, string> = {
      'STARTER_MONTHLY': 'pdt_0NtiZg4nUhgeP9huoSHSP',
      'STARTER_ANNUAL': 'pdt_0NtiZos4nQP7oPbYtm9Zf',
      'GROWTH_OPD_MONTHLY': 'pdt_0NtiZp0sFFmBhJ5MyJXA6',
      'GROWTH_OPD_ANNUAL': 'pdt_0NtiZpIeSRYz2XRTR3JKC',
      'ENTERPRISE_MONTHLY': 'pdt_0NtiZpOOIkuIikuq2mGlM',
      'ENTERPRISE_ANNUAL': 'pdt_0NtiZpOOIkuIikuq2mGlM',
    };
    // Product IDs differ between Dodo test and live mode: env DODO_PRODUCT_<PLAN>_<CYCLE> wins;
    // the built-in IDs are live-mode products, so they are only used in live mode.
    const envProduct = process.env[`DODO_PRODUCT_${upperPlan}_${upperCycle}`];
    const recurringProductId = !customReturnUrl
      ? envProduct || (dodoMode() === 'live_mode' ? RECURRING_PLAN_PRODUCTS[`${upperPlan}_${upperCycle}`] : undefined)
      : undefined;

    const dodoPayload: any = {
      customer: {
        email: String(adminEmail || 'admin@queuelesslabs.com').trim(),
        name: String(hospitalName || 'Hospital Facility').trim(),
      },
      product_cart: recurringProductId
        ? [{ product_id: recurringProductId, quantity: 1 }]
        : [
            {
              product_id: process.env.DODO_SAAS_PRODUCT_ID || (dodoMode() === 'live_mode' ? 'pdt_0Nthmu9Y9ya9hhAj8RxCk' : ''),
              amount: amountCents,
              quantity: 1,
            },
          ],
      return_url: returnUrl,
      metadata: {
        orderRef,
        planId: String(planId),
        billingCycle: upperCycle,
        hospitalName: String(hospitalName),
        source: customReturnUrl ? 'CLINIC_ADDON' : 'SAAS_SUBSCRIPTION',
      },
    };

    if (!recurringProductId) {
      dodoPayload.billing_currency = finalCurrency;
    }

    const dodoResponse = await fetch(`${dodoBaseUrl()}/checkouts`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(dodoPayload),
    });

    const dodoData = (await dodoResponse.json()) as any;
    const checkoutUrl = dodoData?.checkout_url || dodoData?.payment_link;

    if (dodoResponse.ok && checkoutUrl) {
      if (!customReturnUrl) {
        // Remember the checkout so /clinics/subscribe can only provision a workspace for a real, paid one.
        try {
          const tenant = await prisma.tenant.findFirst();
          if (tenant) {
            await prisma.auditLog.create({
              data: {
                tenantId: tenant.id,
                action: 'SAAS_CHECKOUT_CREATED',
                entityType: 'SaasCheckout',
                entityId: orderRef,
                metadata: JSON.stringify({ planId: upperPlan, billingCycle: upperCycle, sessionId: dodoData?.session_id || null }),
              },
            });
          }
        } catch (logErr) {
          console.warn('[payment.ts] checkout log failed', logErr);
        }
      }
      return res.json({
        success: true,
        data: {
          checkoutUrl,
          sessionId: dodoData?.session_id || dodoData?.payment_id || orderRef,
          orderRef,
        },
      });
    }

    return res.status(dodoResponse.status || 400).json({
      success: false,
      error: dodoData?.message || dodoData?.error || 'Dodo Payments checkout creation failed',
      details: dodoData,
    });
  } catch (error: any) {
    console.error('[payment.ts]', error);
    return res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
  }
});
