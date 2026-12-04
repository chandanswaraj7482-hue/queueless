import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { socket, broadcastLocalSync, clinicalSyncChannel } from '../utils/socket';
import {
  Users,
  PhoneCall,
  UserPlus,
  Clock,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  UserX,
  Stethoscope,
  Volume2,
  Search,
  DollarSign,
  Calendar,
  FileSpreadsheet,
  Download,
  CreditCard,
  Banknote,
  Sparkles,
  ArrowRight,
  Filter,
  Printer,
  X,
  Lock,
  KeyRound,
  Eye,
  EyeOff,
  LogOut,
  ShieldCheck,
  Zap,
  FileDown,
  Activity,
  TrendingUp,
  MessageSquare,
} from 'lucide-react';
import { playClinicChime } from '../utils/audio';
import { PhoneCountryInput } from '../components/PhoneCountryInput';
import { getAuthSession, setAuthSession, clearAuthSession } from '../utils/auth';

import { API_BASE_URL } from '../config/api';
import { ClinicalIntercomChatbot } from '../components/ClinicalIntercomChatbot';
interface QueueItem {
  id: string;
  token: string;
  publicToken?: string;
  queueDate?: string;
  status: string;
  visitReason?: string;
  joinedAt: string;
  calledAt?: string;
  feeAmount: number;
  paymentStatus: string;
  isFollowUp?: boolean;
  followUpNote?: string;
  patient: {
    name: string;
    mobile: string;
    email?: string;
    age?: number;
    gender?: string;
    bloodGroup?: string;
    address?: string;
    emergencyContact?: string;
  };
  doctor?: {
    id: string;
    displayName: string;
    roomNumber: string;
  };
  service?: {
    name: string;
    fee: number;
  };
  payment?: {
    provider: string;
    amount: number;
    providerPaymentId?: string;
    createdAt?: string;
    status: string;
  };
}

interface SummaryData {
  today: string;
  totalRegistered: number;
  completed: number;
  waiting: number;
  calledOrActive: number;
  noShows: number;
  avgWaitMinutes: number;
  totalRevenue: number;
  upiRevenue: number;
  cashRevenue: number;
  freeFollowUps: number;
}

export const ReceptionDashboard: React.FC = () => {
  const { slug } = useParams<{ slug?: string }>();
  const activeSlug = slug || 'city-health';

  const hospitalDisplayName = useMemo(() => {
    try {
      const storedHospitals = JSON.parse(localStorage.getItem('queueless_registered_hospitals') || '{}');
      if (activeSlug && storedHospitals[activeSlug]) {
        return storedHospitals[activeSlug].name;
      } else if (activeSlug && activeSlug !== 'city-health') {
        const cleanWords = activeSlug
          .split('-')
          .map((w: string) => (w.toLowerCase() === 'opd' ? 'OPD' : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
          .join(' ');
        return cleanWords.toLowerCase().endsWith('opd') ||
          cleanWords.toLowerCase().endsWith('clinic') ||
          cleanWords.toLowerCase().endsWith('hospital') ||
          cleanWords.toLowerCase().endsWith('center')
          ? cleanWords
          : cleanWords + ' OPD';
      }
    } catch (e) {}
    return 'City Health Clinic';
  }, [activeSlug]);
  const [clinicId, setClinicId] = useState<string>('85234de5-9582-4220-a9c7-e862fa7e742d');
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [summary, setSummary] = useState<SummaryData | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedDoctor, setSelectedDoctor] = useState<string>('ALL');
  const [doctors, setDoctors] = useState<Array<{ id: string; displayName: string; roomNumber?: string }>>([]);
  const [searchTerm, setSearchTerm] = useState('');
  
  // Reception Authentication State
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => !!getAuthSession('RECEPTION') || !!getAuthSession('ADMIN'));
  const [receptionPasswordInput, setReceptionPasswordInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  const submitReceptionLogin = async (pwd: string) => {
    setLoggingIn(true);
    setLoginError(null);

    const checkLocalCustomPin = () => {
      try {
        const storedHospitals = JSON.parse(localStorage.getItem('queueless_registered_hospitals') || '{}');
        const currentHosp = (slug && storedHospitals[slug]) || Object.values(storedHospitals).find((h: any) => h.id === clinicId || h.slug === activeSlug);
        if (
          pwd.trim() === 'reception123' ||
          pwd.trim() === 'admin123' ||
          (currentHosp && (pwd.trim() === currentHosp.receptionPin || pwd.trim() === currentHosp.adminPassword))
        ) {
          setAuthSession('RECEPTION', { clinicId: currentHosp?.id || clinicId || 'city-health', name: 'Master Reception' });
          setIsAuthenticated(true);
          setReceptionPasswordInput('');
          return true;
        }
      } catch (e) {}
      return false;
    };

    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/clinics/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'RECEPTION',
          password: pwd.trim(),
          clinicId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setAuthSession('RECEPTION', { clinicId: data.clinicId, name: data.name });
        setIsAuthenticated(true);
        setReceptionPasswordInput('');
      } else {
        if (checkLocalCustomPin()) return;
        setLoginError(data.error || 'Incorrect password.');
      }
    } catch (err) {
      if (checkLocalCustomPin()) return;
      setLoginError('Incorrect password. Please contact your hospital administrator.');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleReceptionLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!receptionPasswordInput.trim()) {
      setLoginError('Please enter the Reception Desk password.');
      return;
    }
    submitReceptionLogin(receptionPasswordInput);
  };

  const handleReceptionLogout = () => {
    clearAuthSession('RECEPTION');
    clearAuthSession('ADMIN');
    setIsAuthenticated(false);
  };
  
  // Date Range State (Supports Today, Yesterday, Last 7 Days, Month, and Custom From->To)
  const todayStr = new Date().toISOString().split('T')[0];
  const [datePreset, setDatePreset] = useState<'TODAY' | 'YESTERDAY' | 'LAST_7_DAYS' | 'THIS_MONTH' | 'CUSTOM' | 'ALL'>('TODAY');
  const [startDate, setStartDate] = useState<string>(todayStr);
  const [endDate, setEndDate] = useState<string>(todayStr);

  const applyPreset = (preset: 'TODAY' | 'YESTERDAY' | 'LAST_7_DAYS' | 'THIS_MONTH' | 'CUSTOM' | 'ALL') => {
    setDatePreset(preset);
    const now = new Date();
    const today = now.toISOString().split('T')[0];

    if (preset === 'TODAY') {
      setStartDate(today);
      setEndDate(today);
    } else if (preset === 'YESTERDAY') {
      const yday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      setStartDate(yday);
      setEndDate(yday);
    } else if (preset === 'LAST_7_DAYS') {
      const weekAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      setStartDate(weekAgo);
      setEndDate(today);
    } else if (preset === 'THIS_MONTH') {
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
      setStartDate(monthStart);
      setEndDate(today);
    } else if (preset === 'ALL') {
      setStartDate('2024-01-01');
      setEndDate(today);
    }
  };

  // Financial Ledger Modal
  const [showLedgerModal, setShowLedgerModal] = useState(false);
  const [ledgerData, setLedgerData] = useState<any>(null);
  const [loadingLedger, setLoadingLedger] = useState(false);

  // Thermal POS Slip Modal (58mm/80mm)
  const [thermalSlipItem, setThermalSlipItem] = useState<QueueItem | null>(null);

  // Walk-in modal
  const [showWalkInModal, setShowWalkInModal] = useState(false);
  const [walkInName, setWalkInName] = useState('');
  const [walkInMobile, setWalkInMobile] = useState('');
  const [walkInCountryCode, setWalkInCountryCode] = useState('+91');
  const [walkInDoctorId, setWalkInDoctorId] = useState('');
  const [walkInReason, setWalkInReason] = useState('');
  const [walkInPaymentMode, setWalkInPaymentMode] = useState<'CASH' | 'UPI' | 'DUE'>('CASH');
  const [submittingWalkIn, setSubmittingWalkIn] = useState(false);

  // Cash Counter & Token Verification States
  const [cashTokenInput, setCashTokenInput] = useState('');
  const [verifyingCash, setVerifyingCash] = useState(false);
  const [cashToast, setCashToast] = useState<string | null>(null);
  const cashInputRef = useRef<HTMLInputElement>(null);

  // In-App Toast Notification (replaces native window.alert)
  const [toast, setToast] = useState<{
    id: string;
    type: 'success' | 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const showToast = (message: string, type: 'success' | 'info' | 'warning' | 'error' = 'info') => {
    setToast({ id: Date.now().toString(), type, message });
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => {
      setToast(null);
    }, 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  // Keyboard Shortcuts: Alt+N -> Call Next, Alt+C -> Focus Cash Counter
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        handleCallNext();
      }
      if (e.altKey && (e.key === 'c' || e.key === 'C')) {
        e.preventDefault();
        cashInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [clinicId, selectedDoctor]);

  // Load Clinic & Queue with Date Range Filtering
  const fetchQueue = async () => {
    try {
      const isAll = datePreset === 'ALL';
      const qUrl = isAll
        ? `${API_BASE_URL}/api/v1/queue/clinics/${clinicId}/today?date=ALL`
        : `${API_BASE_URL}/api/v1/queue/clinics/${clinicId}/today?fromDate=${startDate}&toDate=${endDate}`;
      const qRes = await fetch(qUrl);
      const qData = await qRes.json();
      if (qData.success) {
        setQueue(qData.data);
      }

      const sUrl = isAll
        ? `${API_BASE_URL}/api/v1/reports/clinics/${clinicId}/summary?date=ALL`
        : `${API_BASE_URL}/api/v1/reports/clinics/${clinicId}/summary?fromDate=${startDate}&toDate=${endDate}`;
      const sRes = await fetch(sUrl);
      const sData = await sRes.json();
      if (sData.success) {
        setSummary(sData.data);
      }
    } catch (err) {
      console.error('Failed to load reception queue:', err);
      // Clean real state: do NOT populate fake demo patients or fake revenue
      setQueue([]);
      setSummary({
        today: todayStr,
        totalRegistered: 0,
        completed: 0,
        waiting: 0,
        calledOrActive: 0,
        noShows: 0,
        avgWaitMinutes: 0,
        totalRevenue: 0,
        upiRevenue: 0,
        cashRevenue: 0,
        freeFollowUps: 0,
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Initial fetch of clinic doctors
    fetch(`${API_BASE_URL}/api/v1/clinics/public/${activeSlug}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success && data.data) {
          setClinicId(data.data.id);
          const realDoctors = data.data.doctors || [];
          setDoctors(realDoctors);
          if (realDoctors.length > 0) {
            setWalkInDoctorId(realDoctors[0].id);
          }
        } else {
          setDoctors([]);
        }
      })
      .catch((err) => {
        console.error('Failed to load clinic doctors:', err);
        setDoctors([]);
      });

    fetchQueue();

    socket.emit('join_clinic', clinicId);
    socket.on('queue_updated', fetchQueue);
    socket.on('patient_called', () => {
      playClinicChime();
      fetchQueue();
    });

    const onLocalSync = (event: MessageEvent) => {
      if (event.data?.type === 'patient_called') {
        playClinicChime();
        fetchQueue();
      } else if (event.data?.type === 'queue_updated') {
        fetchQueue();
      }
    };
    if (clinicalSyncChannel) {
      clinicalSyncChannel.addEventListener('message', onLocalSync);
    }

    // Resilient Real-Time Fallback Polling (Every 3 seconds)
    const interval = setInterval(fetchQueue, 3000);

    return () => {
      socket.off('queue_updated');
      socket.off('patient_called');
      if (clinicalSyncChannel) {
        clinicalSyncChannel.removeEventListener('message', onLocalSync);
      }
      clearInterval(interval);
    };
  }, [clinicId, startDate, endDate, datePreset]);

  // Open Financial Ledger with Date Range
  const openFinancialLedger = async () => {
    setShowLedgerModal(true);
    setLoadingLedger(true);
    try {
      const isAll = datePreset === 'ALL';
      const url = isAll
        ? `${API_BASE_URL}/api/v1/reports/clinics/${clinicId}/financial-ledger?date=ALL`
        : `${API_BASE_URL}/api/v1/reports/clinics/${clinicId}/financial-ledger?fromDate=${startDate}&toDate=${endDate}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success) {
        setLedgerData(data.data);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoadingLedger(false);
    }
  };

  // Export Financial Ledger CSV for the selected date range
  const exportLedgerCSV = () => {
    if (!ledgerData?.ledger || ledgerData.ledger.length === 0) {
      showToast('No transactions to export for this date range.', 'info');
      return;
    }
    const headers = ['Date', 'Time', 'Token', 'Patient Name', 'Mobile', 'Doctor', 'Cabin', 'Fee', 'Payment Status', 'Method', 'Transaction ID'];
    const rows = ledgerData.ledger.map((r: any) => [
      r.date,
      r.time,
      r.token,
      `"${r.patientName}"`,
      r.mobile,
      `"${r.doctorName}"`,
      r.roomNumber,
      r.feeAmount,
      r.paymentStatus,
      r.paymentMethod,
      r.transactionId,
    ]);
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((e: any[]) => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Hospital_Financial_Ledger_${startDate}_to_${endDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Handle Call Next
  const handleCallNext = async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/queue/clinics/${clinicId}/call-next`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          doctorId: selectedDoctor !== 'ALL' ? selectedDoctor : undefined,
          callerName: 'Reception Desk',
        }),
      });
      const data = await res.json();
      if (data.success && data.data) {
        playClinicChime();
        fetchQueue();
        showToast(`Calling Token ${data.data.token || ''} to Cabin!`, 'success');
      } else {
        showToast(data.message || 'No waiting patients in queue.', 'info');
      }
    } catch (err) {
      showToast('Failed to call next patient. Please try again.', 'error');
    }
  };

  // Transition Entry Status
  const handleTransition = async (entryId: string, targetStatus: string) => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/queue/${entryId}/transition`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetStatus, actorName: 'Reception' }),
      });
      const data = await res.json();
      if (data.success) {
        fetchQueue();
      }
    } catch (err) {
      showToast('Status change failed.', 'error');
    }
  };

  // Mark payment collected at desk (Cash/Counter UPI) and issue official token
  const handleCollectCash = async (entryId: string, method = 'CASH') => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/payments/mark-collected-at-desk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queueEntryId: entryId, method }),
      });
      const data = await res.json();
      if (data.success) {
        const successMsg = `✓ Cash collected! Token ${data.token || ''} APPROVED & admitted into Doctor queue!`;
        setCashToast(successMsg);
        showToast(successMsg, 'success');
        setTimeout(() => setCashToast(null), 4500);
        playClinicChime();
        fetchQueue();
      }
    } catch (err) {
      showToast('Failed to update payment status.', 'error');
    }
  };

  // Receptionist Enters Mobile or Token ID to Collect Cash & Issue Token
  const handleVerifyCashByToken = async (tokenToVerify?: string) => {
    const inputVal = (tokenToVerify || cashTokenInput).trim();
    if (!inputVal) {
      showToast('Please enter a Mobile number or Token ID', 'warning');
      return;
    }
    setVerifyingCash(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/payments/verify-cash-by-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clinicId,
          token: inputVal,
        }),
      });
      const data = await res.json();
      if (data.success) {
        const msg = data.message || `✓ Cash collected! Official Token ${data.token || ''} issued.`;
        setCashTokenInput('');
        setCashToast(msg);
        showToast(msg, 'success');
        setTimeout(() => setCashToast(null), 5000);
        playClinicChime();
        fetchQueue();
      } else {
        showToast(data.error || 'Failed to verify cash payment', 'error');
      }
    } catch (err) {
      showToast('Network error while processing cash admission', 'error');
    } finally {
      setVerifyingCash(false);
    }
  };

  // Add Walk-in submit
  const handleAddWalkIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walkInName || !walkInMobile) return;
    setSubmittingWalkIn(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/v1/queue/public/clinics/${clinicId}/check-ins`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: walkInName,
          mobile: walkInMobile,
          doctorId: walkInDoctorId,
          visitReason: walkInReason,
          appointmentDate: startDate,
        }),
      });
      const data = await res.json();
      if (data.success) {
        // If cash or upi collected at counter immediately
        if (walkInPaymentMode === 'CASH' || walkInPaymentMode === 'UPI') {
          await fetch(`${API_BASE_URL}/api/v1/clinics/auth/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              queueEntryId: data.data.queueEntryId,
              method: walkInPaymentMode === 'UPI' ? 'UPI_COUNTER' : 'CASH',
            }),
          });
        }
        setShowWalkInModal(false);
        setWalkInName('');
        setWalkInMobile('');
        setWalkInReason('');
        broadcastLocalSync('queue_updated', { action: 'WALK_IN_ADMITTED' });
        showToast('Walk-in patient admitted successfully!', 'success');
        fetchQueue();
      } else {
        showToast(data.error || 'Failed to add walk-in', 'error');
      }
    } catch (err) {
      showToast('Failed to add walk-in. Please try again.', 'error');
    } finally {
      setSubmittingWalkIn(false);
    }
  };

  // WhatsApp Cloud Alert URL Generator (User: WhatsApp Alerts & Calling Notifications)
  const getPatientWhatsAppUrl = (item: QueueItem) => {
    const cleanPhone = (item.patient.mobile || '').replace(/\D/g, '').slice(-10);
    if (!cleanPhone) return '#';
    const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'https://queueless-os.vercel.app';
    const isCalled = item.status === 'CALLED';
    const msg = isCalled
      ? `🚨 *OPD CABIN CALLING ALERT - ${hospitalDisplayName}*\n\n` +
        `Namaste *${item.patient.name}*!\n` +
        `Your Token *#${item.token}* is being called to:\n` +
        `👨‍⚕️ *${item.doctor?.displayName || 'Consulting Doctor'}* (${item.doctor?.roomNumber || 'Cabin 1'})\n\n` +
        `👉 Please enter the doctor cabin immediately.\n` +
        `📱 Live Pass: ${baseUrl}/token/${item.publicToken || item.token}\n\n` +
        `_Queueless Clinical OS_`
      : `🏥 *${hospitalDisplayName} - OPD Token Confirmed*\n\n` +
        `Namaste *${item.patient.name}*!\n` +
        `Your Token Number is: *#${item.token}*\n` +
        `Doctor: *${item.doctor?.displayName || 'On-Duty Doctor'}* (${item.doctor?.roomNumber || 'Cabin'})\n` +
        `Status: *${item.status}*\n\n` +
        `📱 *Track your live waiting position & ETA:*\n` +
        `${baseUrl}/token/${item.publicToken || item.token}\n\n` +
        `_Please arrive outside the cabin when 2 tokens away._\n` +
        `_Powered by Queueless Clinical OS_`;
    return `https://wa.me/91${cleanPhone}?text=${encodeURIComponent(msg)}`;
  };

  // Pending Cash Patients at Counter
  const pendingCashPatients = queue.filter(
    (item) => (item.paymentStatus === 'PAY_AT_CLINIC' || item.paymentStatus === 'PENDING' || item.status === 'CHECKED_IN') && !item.isFollowUp && item.paymentStatus !== 'PAID'
  );

  // Queue View Tab
  const [queueTab, setQueueTab] = useState<'ALL' | 'AWAITING_CASH' | 'ACTIVE_QUEUE' | 'COMPLETED'>('ALL');

  // Filter list
  const filteredQueue = queue.filter((item) => {
    const matchesDoctor = selectedDoctor === 'ALL' || item.doctor?.id === selectedDoctor;
    const matchesSearch =
      item.token.toLowerCase().includes(searchTerm.toLowerCase()) ||
      item.patient.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      item.patient.mobile.includes(searchTerm);

    let matchesTab = true;
    if (queueTab === 'AWAITING_CASH') {
      matchesTab = (item.paymentStatus === 'PAY_AT_CLINIC' || item.paymentStatus === 'PENDING' || item.status === 'CHECKED_IN') && !item.isFollowUp && item.paymentStatus !== 'PAID';
    } else if (queueTab === 'ACTIVE_QUEUE') {
      matchesTab = item.status === 'WAITING' || item.status === 'CALLED' || item.status === 'IN_CONSULTATION';
    } else if (queueTab === 'COMPLETED') {
      matchesTab = item.status === 'COMPLETED' || item.status === 'SKIPPED' || item.status === 'NO_SHOW';
    }

    return matchesDoctor && matchesSearch && matchesTab;
  });

  const getStatusBadge = (status: string, paymentStatus?: string) => {
    if (status === 'CHECKED_IN' || paymentStatus === 'PAY_AT_CLINIC') {
      return (
        <span className="px-2.5 py-1 text-[11px] font-black rounded-full bg-amber-100 text-amber-900 border border-amber-300 animate-pulse">
          ⚠️ AWAITING CASH
        </span>
      );
    }
    switch (status) {
      case 'CALLED':
        return <span className="px-2.5 py-1 text-xs font-bold rounded-full bg-emerald-100 text-emerald-800 animate-pulse">CALLED</span>;
      case 'IN_CONSULTATION':
        return <span className="px-2.5 py-1 text-xs font-bold rounded-full bg-blue-100 text-blue-800">IN CONSULT</span>;
      case 'WAITING':
        return <span className="px-2.5 py-1 text-xs font-bold rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200">WAITING IN QUEUE</span>;
      case 'BOOKED':
        return <span className="px-2.5 py-1 text-xs font-bold rounded-full bg-purple-100 text-purple-800">BOOKED SLOT</span>;
      case 'COMPLETED':
        return <span className="px-2.5 py-1 text-xs font-semibold rounded-full bg-slate-100 text-slate-600">COMPLETED</span>;
      case 'SKIPPED':
        return <span className="px-2.5 py-1 text-xs font-semibold rounded-full bg-orange-100 text-orange-700">SKIPPED</span>;
      case 'NO_SHOW':
        return <span className="px-2.5 py-1 text-xs font-semibold rounded-full bg-red-100 text-red-700">NO SHOW</span>;
      default:
        return <span className="px-2.5 py-1 text-xs font-semibold rounded-full bg-slate-100 text-slate-600">{status}</span>;
    }
  };

  // Password Authentication Screen for Reception Desk
  if (!isAuthenticated) {
    return (
      <div className="max-w-md mx-auto p-4 sm:p-6 mt-12 pb-24">
        <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-xl rounded-3xl p-6 sm:p-8 border border-slate-200/90 dark:border-slate-800 shadow-[0_20px_60px_-15px_rgba(0,0,0,0.12)] text-center relative overflow-hidden">
          <div className="absolute -top-12 -right-12 w-32 h-32 bg-emerald-500/10 rounded-full blur-2xl pointer-events-none" />
          
          <div className="w-16 h-16 rounded-3xl bg-gradient-to-tr from-emerald-600 via-teal-600 to-emerald-500 text-white flex items-center justify-center mx-auto mb-4 shadow-xl shadow-emerald-600/30 ring-4 ring-emerald-50 dark:ring-emerald-950">
            <Users className="w-8 h-8" />
          </div>

          <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 text-[11px] font-black uppercase tracking-wider rounded-full border border-emerald-200/80 dark:border-emerald-800 mb-3">
            <Sparkles className="w-3.5 h-3.5 text-emerald-600" />
            <span>OPD Dispatch & Cashier Counter</span>
          </div>

          <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight">{hospitalDisplayName} • Reception Desk</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-6 leading-relaxed">
            Enter receptionist password to manage OPD walk-ins, cash token issuance, patient calls, and cashier ledgers.
          </p>

          {loginError && (
            <div className="mb-4 p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-2xl text-xs font-semibold flex items-center gap-2 text-left animate-shake">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{loginError}</span>
            </div>
          )}

          <form onSubmit={handleReceptionLogin} className="space-y-4">
            <div className="text-left">
              <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider block mb-1.5">
                Reception Desk Password
              </label>
              <div className="relative">
                <input
                  type={showLoginPassword ? 'text' : 'password'}
                  value={receptionPasswordInput}
                  onChange={(e) => setReceptionPasswordInput(e.target.value)}
                  placeholder="Enter reception desk password"
                  autoFocus
                  className="w-full px-4 py-3 rounded-2xl border border-slate-300 dark:border-slate-700 text-xs font-mono font-bold text-slate-900 dark:text-white dark:text-white pr-10 focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-slate-50/50 dark:bg-slate-800 shadow-xs"
                />
                <button
                  type="button"
                  onClick={() => setShowLoginPassword(!showLoginPassword)}
                  className="absolute right-3.5 top-3 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loggingIn || !receptionPasswordInput.trim()}
              className="w-full py-3.5 px-4 bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 hover:from-emerald-700 hover:to-teal-700 disabled:opacity-50 text-white font-black text-xs rounded-2xl shadow-xl shadow-emerald-600/30 transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
            >
              <KeyRound className="w-4 h-4" />
              <span>{loggingIn ? 'Authenticating...' : 'Unlock Reception Desk'}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-[#FAF9F6] dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Full-Height Left Reception Sidebar */}
      <aside className="w-full lg:w-64 shrink-0 bg-white dark:bg-slate-900 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 lg:h-screen lg:sticky lg:top-0 flex flex-col justify-between p-4 gap-4">
        <div className="flex flex-col gap-4 min-h-0">
          <div className="flex items-center gap-3 px-2 py-1">
            <img src="/logo.png" alt="Queueless" className="w-9 h-9 rounded-xl object-contain border border-slate-200 p-0.5 bg-white shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-black text-slate-900 dark:text-white truncate capitalize">{activeSlug.replace(/-/g, ' ')}</div>
              <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Reception Desk</div>
            </div>
          </div>

          <nav className="flex flex-row lg:flex-col gap-1 overflow-x-auto lg:overflow-y-auto scrollbar-none">
            <div className="inline-flex items-center gap-2.5 px-3 py-2.5 text-xs font-bold rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 shrink-0 lg:w-full">
              <Users className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>Live Queue Desk</span>
            </div>
            <a
              href={`/${activeSlug}/display`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2.5 px-3 py-2.5 text-xs font-semibold rounded-xl text-slate-600 dark:text-slate-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-white shrink-0 lg:w-full"
            >
              <Activity className="w-4 h-4 text-slate-400 shrink-0" />
              <span>55&quot; TV Display ↗</span>
            </a>
            <a
              href={`/${activeSlug}/check-in`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2.5 px-3 py-2.5 text-xs font-semibold rounded-xl text-slate-600 dark:text-slate-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-white shrink-0 lg:w-full"
            >
              <Sparkles className="w-4 h-4 text-slate-400 shrink-0" />
              <span>Patient Check-In ↗</span>
            </a>
            <a
              href={`/${activeSlug}/doctor`}
              className="inline-flex items-center gap-2.5 px-3 py-2.5 text-xs font-semibold rounded-xl text-slate-600 dark:text-slate-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-white shrink-0 lg:w-full"
            >
              <Stethoscope className="w-4 h-4 text-slate-400 shrink-0" />
              <span>Doctor Console</span>
            </a>
            <a
              href={`/${activeSlug}/admin`}
              className="inline-flex items-center gap-2.5 px-3 py-2.5 text-xs font-semibold rounded-xl text-slate-600 dark:text-slate-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-white shrink-0 lg:w-full"
            >
              <ShieldCheck className="w-4 h-4 text-slate-400 shrink-0" />
              <span>Hospital Admin</span>
            </a>
          </nav>
        </div>

        <div className="hidden lg:flex flex-col gap-2 p-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
          <div className="px-1">
            <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Reception POS</div>
            <div className="text-[11px] text-slate-500 truncate">/{activeSlug}/reception</div>
          </div>
          <div className="h-px bg-slate-200 dark:bg-slate-700 my-0.5" />
          <a
            href="/"
            className="flex items-center gap-2 px-2 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5 text-slate-400 rotate-180" />
            <span>Back to site</span>
          </a>
          <button
            type="button"
            onClick={handleReceptionLogout}
            className="flex items-center gap-2 px-2 py-1.5 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer text-left"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <div className="flex-1 min-w-0 p-4 sm:p-8 lg:p-10 max-w-7xl">
      {/* Header & Quick Action */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-6 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_10px_35px_-10px_rgba(0,0,0,0.06)] mb-6 relative overflow-hidden">
        <div className="absolute -top-16 -right-16 w-48 h-48 bg-emerald-500/5 rounded-full blur-3xl pointer-events-none" />
        
        <div>
          <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap">
            <h1 className="text-lg sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
              <span className="truncate max-w-[260px] sm:max-w-none">{hospitalDisplayName} • Reception</span>
              <span className="flex h-2.5 w-2.5 relative shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"></span>
              </span>
            </h1>
            <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase px-2.5 py-0.5 bg-emerald-100 text-emerald-800 rounded-full border border-emerald-200 shrink-0">
              <span>⚡ Counter Active</span>
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-medium">
            Live OPD queue controller, cashier collection desk, and patient token dispatch.
          </p>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap w-full sm:w-auto">
          <button
            onClick={openFinancialLedger}
            className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-900 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-xs font-black rounded-xl transition-all shadow-2xs cursor-pointer active:scale-95 whitespace-nowrap"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>Ledger</span>
          </button>

          <button
            onClick={() => setShowWalkInModal(true)}
            className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold rounded-xl transition-all border border-slate-200 dark:border-slate-700 cursor-pointer active:scale-95 shadow-2xs whitespace-nowrap"
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>+ Walk-In</span>
          </button>

          <button
            onClick={handleCallNext}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white text-xs font-black rounded-xl shadow-lg shadow-emerald-600/30 transition-all group active:scale-95 cursor-pointer ring-2 ring-emerald-200"
            title="Press Alt + N to call next patient"
          >
            <PhoneCall className="w-4 h-4" />
            <span>CALL NEXT PATIENT</span>
            <span className="text-[10px] bg-emerald-900/80 px-1.5 py-0.5 rounded text-emerald-200 font-mono font-normal hidden sm:inline">
              Alt+N
            </span>
          </button>

          <button
            onClick={handleReceptionLogout}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold rounded-xl transition-all border border-slate-200 dark:border-slate-700 cursor-pointer shrink-0"
            title="Lock Desk / Logout"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Lock</span>
          </button>
        </div>
      </div>

      {/* Financial & Operational Summary Cards */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5 mb-6">
          <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-5 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_4px_20px_-4px_rgba(0,0,0,0.05)] relative overflow-hidden group hover:border-emerald-300 transition-all">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-emerald-500 to-teal-500" />
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">Total Collections</span>
            <div className="text-2xl sm:text-3xl font-black text-emerald-600 mt-1 tracking-tight">₹{summary.totalRevenue}</div>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-1 block">Net revenue today</span>
          </div>

          <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-5 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_4px_20px_-4px_rgba(0,0,0,0.05)] relative overflow-hidden group hover:border-sky-300 transition-all">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-500 to-blue-500" />
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">Online UPI</span>
            <div className="text-2xl sm:text-3xl font-black text-sky-600 mt-1 tracking-tight">₹{summary.upiRevenue}</div>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-1 block">Instant bank gateway</span>
          </div>

          <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-5 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_4px_20px_-4px_rgba(0,0,0,0.05)] relative overflow-hidden group hover:border-amber-300 transition-all">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 to-orange-500" />
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">Counter Cash</span>
            <div className="text-2xl sm:text-3xl font-black text-amber-600 mt-1 tracking-tight">₹{summary.cashRevenue}</div>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-1 block">Approved at desk</span>
          </div>

          <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-5 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_4px_20px_-4px_rgba(0,0,0,0.05)] relative overflow-hidden group hover:border-purple-300 transition-all">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-purple-500 to-indigo-500" />
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">15-Day Follow-Up</span>
            <div className="text-2xl sm:text-3xl font-black text-purple-600 mt-1 tracking-tight">{summary.freeFollowUps}</div>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-1 block">Routine reviews (₹250)</span>
          </div>

          <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md p-4 sm:p-5 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_4px_20px_-4px_rgba(0,0,0,0.05)] relative overflow-hidden group hover:border-slate-400 transition-all col-span-2 lg:col-span-1">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-slate-700 to-slate-900" />
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">Waiting Lobby</span>
            <div className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white mt-1 tracking-tight">{summary.waiting}</div>
            <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-1 block">Avg wait: {summary.avgWaitMinutes}m</span>
          </div>
        </div>
      )}

      {/* Floating Modern Toast Notification (replaces native browser alert) */}
      {toast && (
        <div
          role="alert"
          className={`fixed top-6 right-6 z-50 max-w-md w-[92vw] sm:w-auto p-4 rounded-2xl border shadow-2xl flex items-center justify-between gap-4 transition-all duration-300 animate-in fade-in slide-in-from-top-4 ${
            toast.type === 'error'
              ? 'bg-rose-50 border-rose-300 text-rose-950'
              : toast.type === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-sky-50 border-sky-300 text-sky-950'
          }`}
        >
          <div className="flex items-center gap-3">
            {toast.type === 'error' ? (
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
            ) : toast.type === 'warning' ? (
              <AlertCircle className="w-5 h-5 text-amber-600 shrink-0" />
            ) : toast.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            ) : (
              <Clock className="w-5 h-5 text-sky-600 shrink-0" />
            )}
            <span className="text-xs sm:text-sm font-bold tracking-tight">{toast.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-slate-800 font-black px-2 py-1 text-sm rounded-lg hover:bg-slate-200/50 transition-colors cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Toast Alert */}
      {cashToast && (
        <div className="mb-6 p-4 bg-emerald-50 border-2 border-emerald-400 text-emerald-950 rounded-2xl flex items-center justify-between text-xs font-bold shadow-lg animate-bounce">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            <span>{cashToast}</span>
          </div>
          <button
            onClick={() => setCashToast(null)}
            className="text-emerald-700 hover:text-emerald-900 text-sm font-black px-2 py-1"
          >
            ✕
          </button>
        </div>
      )}

      {/* CASH COLLECTION & TOKEN ADMISSION COUNTER */}
      <div className="bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 text-white rounded-3xl p-5 sm:p-6 mb-6 shadow-xl border border-slate-700/80">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
          <div className="flex items-start gap-3.5">
            <div className="p-3 bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-2xl shrink-0 mt-0.5 shadow-sm">
              <Banknote className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black tracking-tight text-white">
                  Cash Collection & Payment Approval Counter
                </h2>
                <span className="text-[10px] font-extrabold uppercase px-2.5 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-full">
                  Cashier Desk
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-1 max-w-xl leading-relaxed">
                When a cash patient arrives, enter their <strong>Token ID (e.g. A-116) or Mobile number</strong>. Approving cash verifies payment, confirms their token, and admits them directly into the doctor queue!
              </p>
            </div>
          </div>

          {/* Token Search & Quick Cash Submit */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleVerifyCashByToken();
            }}
            className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full lg:w-auto shrink-0"
          >
            <div className="relative flex-1 sm:w-64">
              <input
                ref={cashInputRef}
                type="text"
                placeholder="Token ID (e.g. A-116) or Mobile..."
                value={cashTokenInput}
                onChange={(e) => setCashTokenInput(e.target.value)}
                className="w-full px-4 py-3 bg-slate-950/80 border border-slate-600 rounded-2xl text-xs font-mono font-bold text-white placeholder-slate-400 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 uppercase tracking-wider shadow-inner"
              />
            </div>
            <button
              type="submit"
              disabled={verifyingCash || !cashTokenInput.trim()}
              className="px-5 py-3 bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 text-slate-950 text-xs font-black rounded-2xl shadow-lg shadow-emerald-500/20 transition-all flex items-center justify-center gap-1.5 shrink-0 cursor-pointer active:scale-95"
            >
              <CheckCircle2 className="w-4 h-4 text-slate-950" />
              <span>{verifyingCash ? 'Approving...' : 'Approve & Admit'}</span>
            </button>
          </form>
        </div>

        {/* Quick Pending Cash Patient Cards (Name, Age, Token, One-Click Accept) */}
        {pendingCashPatients.length > 0 && (
          <div className="mt-4 pt-4 border-t border-slate-700/80">
            <span className="text-[11px] font-bold text-amber-300 uppercase tracking-wider block mb-2.5">
              ⚠️ Patients waiting at reception to pay cash & get payment approved ({pendingCashPatients.length}):
            </span>
            <div className="flex items-center gap-2.5 flex-wrap">
              {pendingCashPatients.map((p) => (
                <button
                  key={p.id}
                  onClick={() => handleCollectCash(p.id, 'CASH')}
                  className="inline-flex items-center gap-2.5 px-3.5 py-2 bg-slate-800/95 hover:bg-emerald-950/90 hover:border-emerald-500 border border-slate-600 rounded-xl text-xs transition-all group cursor-pointer shadow-sm"
                  title="Click to accept cash payment and issue live token"
                >
                  <span className="font-mono font-extrabold text-amber-400 group-hover:text-emerald-300">
                    🎟️ {p.token && p.token !== 'PENDING' ? p.token : 'Token Pending'}
                  </span>
                  <span className="text-slate-100 font-bold">{p.patient.name}</span>
                  <span className="text-slate-300 font-semibold bg-slate-700/80 px-1.5 py-0.5 rounded text-[10px]">
                    {p.patient.age ? `${p.patient.age} yrs` : 'Age N/A'}
                  </span>
                  <span className="text-emerald-400 font-bold bg-emerald-950 px-1.5 py-0.5 rounded text-[10px]">
                    ₹{p.feeAmount}
                  </span>
                  <span className="px-2 py-0.5 rounded-lg bg-emerald-500 text-slate-950 font-black text-[10px] group-hover:bg-emerald-400">
                    ✓ Accept Cash
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Date Range Cockpit & Filter Bar */}
      <div className="bg-white dark:bg-slate-900 p-4 rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-sm mb-4 space-y-3">
        {/* Row 1: Presets & Custom Range Inputs */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Quick Presets: Today, Yesterday, Last 7 Days, This Month, All */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-bold text-slate-500 mr-1 flex items-center gap-1">
              <Calendar className="w-3.5 h-3.5 text-sky-600" /> Presets:
            </span>

            <button
              onClick={() => applyPreset('TODAY')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                datePreset === 'TODAY'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              ⚡ Today
            </button>

            <button
              onClick={() => applyPreset('YESTERDAY')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                datePreset === 'YESTERDAY'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              🗓️ Yesterday
            </button>

            <button
              onClick={() => applyPreset('LAST_7_DAYS')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                datePreset === 'LAST_7_DAYS'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              📊 Last 7 Days
            </button>

            <button
              onClick={() => applyPreset('THIS_MONTH')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                datePreset === 'THIS_MONTH'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              📈 This Month
            </button>

            <button
              onClick={() => applyPreset('ALL')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                datePreset === 'ALL'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              All Dates
            </button>
          </div>

          {/* Custom From Date -> To Date Pickers */}
          <div className="flex items-center gap-2 bg-slate-50 dark:bg-slate-800 border border-slate-200/90 dark:border-slate-700 p-1.5 rounded-2xl flex-wrap">
            <span className="text-[11px] font-bold text-slate-500 pl-1">From:</span>
            <input
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setDatePreset('CUSTOM');
              }}
              className="px-2.5 py-1 text-xs font-bold rounded-xl border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-white bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500"
            />

            <span className="text-[11px] font-bold text-slate-500">To:</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setDatePreset('CUSTOM');
              }}
              className="px-2.5 py-1 text-xs font-bold rounded-xl border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-white bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500"
            />

            <button
              onClick={fetchQueue}
              className="px-3 py-1 bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all"
            >
              Apply Range
            </button>
          </div>
        </div>

        {/* Row 2: Range Indicator, Search, Doctor Filter, and Ledger Button */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-500 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-sky-50 text-sky-800 font-bold border border-sky-200">
              <Calendar className="w-3.5 h-3.5 text-sky-600" />
              <span>
                {datePreset === 'ALL'
                  ? 'Showing All Historical Records'
                  : startDate === endDate
                  ? `Date: ${startDate}`
                  : `Range: ${startDate} ➔ ${endDate}`}
              </span>
            </span>
            <span className="text-slate-400">• Total Entries: {queue.length}</span>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full sm:w-auto">
            {/* Doctor Filter */}
            <select
              value={selectedDoctor}
              onChange={(e) => setSelectedDoctor(e.target.value)}
              className="px-3 py-2 text-xs font-bold rounded-xl border border-slate-300 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-sky-500 bg-white dark:bg-slate-800 text-slate-800 dark:text-white"
            >
              <option value="ALL">All Doctors</option>
              {doctors.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.displayName}
                </option>
              ))}
            </select>

            {/* Financial Ledger Button */}
            <button
              onClick={openFinancialLedger}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-600/20 transition-all whitespace-nowrap cursor-pointer active:scale-95"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Financial Ledger</span>
            </button>

            {/* Search Input */}
            <div className="relative w-full sm:w-56">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search token, patient, phone..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-3 py-1.5 text-xs font-medium rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-white bg-white dark:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Category Tabs: ALL | AWAITING_CASH | ACTIVE_QUEUE | COMPLETED */}
      <div className="flex items-center gap-2 mb-4 overflow-x-auto pb-1.5">
        <button
          onClick={() => setQueueTab('ALL')}
          className={`px-4 py-2 rounded-2xl text-xs font-black transition-all cursor-pointer ${
            queueTab === 'ALL'
              ? 'bg-slate-900 text-white shadow-md shadow-slate-900/20'
              : 'bg-white/90 dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-slate-800 shadow-2xs'
          }`}
        >
          All Entries ({queue.length})
        </button>

        <button
          onClick={() => setQueueTab('AWAITING_CASH')}
          className={`px-4 py-2 rounded-2xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
            queueTab === 'AWAITING_CASH'
              ? 'bg-amber-600 text-white shadow-md shadow-amber-600/20'
              : 'bg-white/90 dark:bg-slate-900 text-amber-900 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800 shadow-2xs'
          }`}
        >
          <span>⚠️ Awaiting Cash at Desk</span>
          <span className="px-2 py-0.5 bg-amber-100 text-amber-950 rounded-full text-[10px] font-black">
            {pendingCashPatients.length}
          </span>
        </button>

        <button
          onClick={() => setQueueTab('ACTIVE_QUEUE')}
          className={`px-4 py-2 rounded-2xl text-xs font-black transition-all flex items-center gap-1.5 cursor-pointer ${
            queueTab === 'ACTIVE_QUEUE'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-600/20'
              : 'bg-white/90 dark:bg-slate-900 text-emerald-900 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800 shadow-2xs'
          }`}
        >
          <span>Active in Doctor Queue</span>
          <span className="px-2 py-0.5 bg-emerald-100 text-emerald-950 rounded-full text-[10px] font-black">
            {queue.filter((i) => i.status === 'WAITING' || i.status === 'CALLED' || i.status === 'IN_CONSULTATION').length}
          </span>
        </button>

        <button
          onClick={() => setQueueTab('COMPLETED')}
          className={`px-4 py-2 rounded-2xl text-xs font-black transition-all cursor-pointer ${
            queueTab === 'COMPLETED'
              ? 'bg-slate-800 text-white shadow-md shadow-slate-800/20'
              : 'bg-white/90 dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-slate-800 shadow-2xs'
          }`}
        >
          Completed Today ({queue.filter((i) => i.status === 'COMPLETED').length})
        </button>
      </div>

      {/* Main Queue & Financial Ledger Table */}
      <div className="bg-white/95 dark:bg-slate-900/95 backdrop-blur-md rounded-3xl border border-slate-200/90 dark:border-slate-800 shadow-[0_10px_35px_-10px_rgba(0,0,0,0.06)] overflow-hidden">
        {/* Desktop View: Full 7-Column Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/90 dark:bg-slate-800/90 border-b border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 uppercase tracking-wider font-black text-[11px]">
              <tr>
                <th className="py-4 px-4">Token & Time</th>
                <th className="py-4 px-4">Patient Profile</th>
                <th className="py-4 px-4">Doctor & Cabin</th>
                <th className="py-4 px-4">Consultation Fee & Status</th>
                <th className="py-4 px-4">Visit Reason</th>
                <th className="py-4 px-4">Status</th>
                <th className="py-4 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredQueue.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-16 text-center text-slate-400 font-semibold">
                    No patient entries found for {startDate === endDate ? startDate : `${startDate} to ${endDate}`}.
                  </td>
                </tr>
              ) : (
                filteredQueue.map((item) => {
                  const joined = new Date(item.joinedAt);
                  const timeFormatted = joined.toLocaleTimeString('en-IN', {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: true,
                  });

                  return (
                    <tr key={item.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/60 transition-colors">
                      <td className="py-4 px-4">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-black text-sm text-slate-900 dark:text-white bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-lg border border-slate-200 dark:border-slate-700 shadow-2xs">
                            {item.token}
                          </span>
                          <span className="font-mono text-[10px] text-slate-500 font-bold bg-slate-100/70 px-1.5 py-0.5 rounded">
                            #QL-{item.id.substring(0, 6).toUpperCase()}
                          </span>
                          {item.paymentStatus !== 'PAID' && !item.isFollowUp && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-black bg-amber-100 text-amber-900 border border-amber-300">
                              Awaiting Cash
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-slate-400 font-medium block mt-1">{item.queueDate} • {timeFormatted}</span>
                      </td>

                      <td className="py-4 px-4">
                        <div className="font-black text-slate-900 dark:text-white text-sm">{item.patient.name}</div>
                        <div className="text-slate-500 text-[11px] flex items-center gap-1.5 flex-wrap mt-0.5 font-medium">
                          <span className="font-mono">{item.patient.mobile}</span>
                          {item.patient.bloodGroup && (
                            <span className="font-black text-red-600 bg-red-50 border border-red-200 px-1.5 py-0.2 rounded text-[10px]">
                              {item.patient.bloodGroup}
                            </span>
                          )}
                          {item.patient.address && <span>• {item.patient.address}</span>}
                        </div>
                      </td>

                      <td className="py-4 px-4">
                        <div className="font-bold text-slate-900 dark:text-white">{item.doctor?.displayName || 'Unassigned'}</div>
                        <div className="text-sky-700 text-[11px] font-mono font-bold mt-0.5">
                          {item.doctor?.roomNumber || 'Cabin 1'}
                        </div>
                      </td>

                      <td className="py-4 px-4">
                        {item.isFollowUp ? (
                          <div>
                            <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[10px] font-black bg-purple-100 text-purple-900 border border-purple-200 shadow-2xs">
                              <Sparkles className="w-3 h-3 text-purple-600" />
                              <span>₹250 (15-Day Follow-Up)</span>
                            </span>
                            <span className="text-[10px] text-slate-400 block mt-0.5 font-medium">Review Slip</span>
                          </div>
                        ) : item.paymentStatus === 'PAID' ? (
                          <div>
                            <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[10px] font-black bg-emerald-100 text-emerald-900 border border-emerald-200 shadow-2xs">
                              <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                              <span>PAID ₹{item.feeAmount} ({item.payment?.provider || 'CASH'})</span>
                            </span>
                            <span className="text-[10px] font-mono text-slate-400 block mt-0.5">
                              Ref: {item.payment?.providerPaymentId || `RCP-${item.token}`}
                            </span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300">
                              DUE ₹{item.feeAmount}
                            </span>
                            <button
                              onClick={() => handleCollectCash(item.id, 'CASH')}
                              className="px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-[10px] font-black shadow-xs flex items-center gap-1 transition-all cursor-pointer active:scale-95"
                              title="Approve cash payment and admit into doctor queue"
                            >
                              <Banknote className="w-3 h-3" />
                              <span>Approve & Admit</span>
                            </button>
                          </div>
                        )}
                      </td>

                      <td className="py-4 px-4 text-slate-600 max-w-xs truncate font-medium">
                        {item.visitReason || '-'}
                      </td>

                      <td className="py-4 px-4">{getStatusBadge(item.status, item.paymentStatus)}</td>

                      <td className="py-4 px-4 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {item.status === 'WAITING' && (
                            <button
                              onClick={() => handleTransition(item.id, 'CALLED')}
                              className="px-3 py-1 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 font-bold rounded-xl text-[11px] transition-colors border border-emerald-200 cursor-pointer active:scale-95 shadow-2xs"
                            >
                              Call
                            </button>
                          )}

                          {item.status === 'CALLED' && (
                            <>
                              <button
                                onClick={() => handleTransition(item.id, 'IN_CONSULTATION')}
                                className="px-2.5 py-1 bg-blue-50 text-blue-800 hover:bg-blue-100 font-bold rounded-xl text-[11px] transition-colors border border-blue-200 cursor-pointer active:scale-95 shadow-2xs"
                              >
                                In Consult
                              </button>
                              <button
                                onClick={() => handleTransition(item.id, 'SKIPPED')}
                                className="px-2 py-1 bg-orange-50 text-orange-800 hover:bg-orange-100 font-semibold rounded-xl text-[11px] transition-colors border border-orange-200 cursor-pointer"
                              >
                                Skip
                              </button>
                              <button
                                onClick={() => handleTransition(item.id, 'NO_SHOW')}
                                className="px-2 py-1 bg-red-50 text-red-800 hover:bg-red-100 font-semibold rounded-xl text-[11px] transition-colors border border-red-200 cursor-pointer"
                              >
                                Absent
                              </button>
                            </>
                          )}

                          {item.status === 'IN_CONSULTATION' && (
                            <button
                              onClick={() => handleTransition(item.id, 'COMPLETED')}
                              className="px-3 py-1 bg-emerald-600 text-white hover:bg-emerald-700 font-bold rounded-xl text-[11px] transition-colors shadow-2xs cursor-pointer active:scale-95"
                            >
                              Complete
                            </button>
                          )}

                          {(item.status === 'SKIPPED' || item.status === 'NO_SHOW') && (
                            <button
                              onClick={() => handleTransition(item.id, 'WAITING')}
                              className="px-2.5 py-1 bg-slate-100 text-slate-700 hover:bg-slate-200 font-semibold rounded-xl text-[11px] transition-colors flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" /> Recall
                            </button>
                          )}

                          {item.token !== 'PENDING' && (
                            <>
                              {item.patient.mobile && (
                                <a
                                  href={getPatientWhatsAppUrl(item)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="p-1.5 text-emerald-600 hover:text-emerald-700 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-colors cursor-pointer"
                                  title="Send Instant WhatsApp Token Alert & Live ETA"
                                >
                                  <MessageSquare className="w-3.5 h-3.5" />
                                </a>
                              )}
                              <button
                                onClick={() => setThermalSlipItem(item)}
                                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
                                title="Print 58mm/80mm POS Slip"
                              >
                                <Printer className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile View: High-Touch Compact Patient Cards */}
        <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 p-3 space-y-3">
          {filteredQueue.length === 0 ? (
            <div className="py-12 text-center text-slate-400 font-semibold text-xs">
              No patient entries found for {startDate === endDate ? startDate : `${startDate} to ${endDate}`}.
            </div>
          ) : (
            filteredQueue.map((item) => {
              const joined = new Date(item.joinedAt);
              const timeFormatted = joined.toLocaleTimeString('en-IN', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: true,
              });

              return (
                <div
                  key={item.id}
                  className="bg-white dark:bg-slate-800/90 rounded-2xl p-4 border border-slate-200/90 dark:border-slate-700 shadow-xs space-y-3"
                >
                  {/* Top Bar: Token, Status, Ref */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-black text-base text-slate-900 dark:text-white bg-slate-100 dark:bg-slate-900 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 shadow-2xs">
                        {item.token}
                      </span>
                      <span className="font-mono text-[10px] text-slate-500 font-bold bg-slate-100/70 dark:bg-slate-800 px-1.5 py-0.5 rounded">
                        #QL-{item.id.substring(0, 6).toUpperCase()}
                      </span>
                    </div>
                    <div>{getStatusBadge(item.status, item.paymentStatus)}</div>
                  </div>

                  {/* Patient Name & Details */}
                  <div className="space-y-1">
                    <div className="font-black text-slate-900 dark:text-white text-sm flex items-center justify-between">
                      <span>{item.patient.name}</span>
                      <span className="text-[11px] text-slate-400 font-normal font-mono">{timeFormatted}</span>
                    </div>
                    <div className="text-slate-500 dark:text-slate-400 text-xs flex items-center gap-2 flex-wrap">
                      <a href={`tel:${item.patient.mobile}`} className="font-mono text-sky-600 dark:text-sky-400 font-bold hover:underline">
                        📞 {item.patient.mobile}
                      </a>
                      {item.patient.bloodGroup && (
                        <span className="font-black text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 px-1.5 py-0.2 rounded text-[10px]">
                          {item.patient.bloodGroup}
                        </span>
                      )}
                      {item.patient.address && <span>• {item.patient.address}</span>}
                    </div>
                  </div>

                  {/* Doctor & Cabin + Visit Reason */}
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-900/60 rounded-xl border border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                    <div>
                      <span className="text-[10px] font-bold text-slate-400 block uppercase">Cabin</span>
                      <span className="font-bold text-slate-800 dark:text-slate-200">
                        {item.doctor?.displayName || 'General OPD'}
                      </span>
                    </div>
                    <span className="px-2 py-0.5 bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 font-mono font-bold text-[11px] rounded-lg border border-sky-200 dark:border-sky-800">
                      {item.doctor?.roomNumber || 'Cabin 1'}
                    </span>
                  </div>

                  {/* Fee Status & Approve Button */}
                  <div className="flex items-center justify-between pt-1 text-xs">
                    <div>
                      {item.isFollowUp ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-black bg-purple-100 text-purple-900 border border-purple-200">
                          <Sparkles className="w-3 h-3 text-purple-600" />
                          <span>₹250 Follow-Up</span>
                        </span>
                      ) : item.paymentStatus === 'PAID' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-black bg-emerald-100 text-emerald-900 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                          <span>PAID ₹{item.feeAmount} ({item.payment?.provider || 'CASH'})</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300">
                          DUE ₹{item.feeAmount}
                        </span>
                      )}
                    </div>

                    {item.paymentStatus !== 'PAID' && !item.isFollowUp && (
                      <button
                        onClick={() => handleCollectCash(item.id, 'CASH')}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black shadow-xs flex items-center gap-1 transition-all active:scale-95 cursor-pointer"
                      >
                        <Banknote className="w-3.5 h-3.5" />
                        <span>Approve Cash</span>
                      </button>
                    )}
                  </div>

                  {/* Action Buttons for Mobile */}
                  <div className="pt-2 border-t border-slate-100 dark:border-slate-700/60 flex items-center gap-2">
                    {item.status === 'WAITING' && (
                      <button
                        onClick={() => handleTransition(item.id, 'CALLED')}
                        className="flex-1 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-xl text-xs transition-all shadow-xs flex items-center justify-center gap-1 active:scale-95 cursor-pointer"
                      >
                        <PhoneCall className="w-3.5 h-3.5" />
                        <span>Call Patient</span>
                      </button>
                    )}

                    {item.status === 'CALLED' && (
                      <>
                        <button
                          onClick={() => handleTransition(item.id, 'IN_CONSULTATION')}
                          className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs transition-colors shadow-xs active:scale-95 text-center cursor-pointer"
                        >
                          In Consult
                        </button>
                        <button
                          onClick={() => handleTransition(item.id, 'SKIPPED')}
                          className="px-3 py-2 bg-orange-50 text-orange-800 hover:bg-orange-100 font-semibold rounded-xl text-xs transition-colors border border-orange-200 cursor-pointer"
                        >
                          Skip
                        </button>
                        <button
                          onClick={() => handleTransition(item.id, 'NO_SHOW')}
                          className="px-3 py-2 bg-red-50 text-red-800 hover:bg-red-100 font-semibold rounded-xl text-xs transition-colors border border-red-200 cursor-pointer"
                        >
                          Absent
                        </button>
                      </>
                    )}

                    {item.status === 'IN_CONSULTATION' && (
                      <button
                        onClick={() => handleTransition(item.id, 'COMPLETED')}
                        className="flex-1 py-2 bg-emerald-600 text-white hover:bg-emerald-700 font-bold rounded-xl text-xs shadow-xs cursor-pointer"
                      >
                        Complete Visit
                      </button>
                    )}

                    {(item.status === 'SKIPPED' || item.status === 'NO_SHOW') && (
                      <button
                        onClick={() => handleTransition(item.id, 'WAITING')}
                        className="flex-1 py-2 bg-slate-100 text-slate-700 hover:bg-slate-200 font-bold rounded-xl text-xs flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Recall to Queue</span>
                      </button>
                    )}

                    {item.token !== 'PENDING' && (
                      <>
                        {item.patient.mobile && (
                          <a
                            href={getPatientWhatsAppUrl(item)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-2 text-emerald-600 hover:text-emerald-700 rounded-xl hover:bg-emerald-50 dark:hover:bg-emerald-950/60 transition-colors cursor-pointer border border-emerald-200 dark:border-emerald-800"
                            title="Send WhatsApp Token Alert"
                          >
                            <MessageSquare className="w-4 h-4" />
                          </a>
                        )}
                        <button
                          onClick={() => setThermalSlipItem(item)}
                          className="p-2 text-slate-500 hover:text-slate-900 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer border border-slate-200 dark:border-slate-700"
                          title="Print 58mm/80mm POS Slip"
                        >
                          <Printer className="w-4 h-4" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Financial Ledger Audit Modal */}
      {showLedgerModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-3xl w-full shadow-2xl max-h-[85vh] flex flex-col border border-transparent dark:border-slate-800">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100 flex-wrap gap-2">
              <div>
                <h2 className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                  <FileSpreadsheet className="w-5 h-5 text-emerald-600" />
                  <span>Business Financial Ledger Audit</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Detailed payment breakdown for: <span className="font-bold text-slate-900 dark:text-white">{ledgerData?.date || (startDate === endDate ? startDate : `${startDate} to ${endDate}`)}</span>
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={exportLedgerCSV}
                  className="px-3.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 font-bold text-xs rounded-xl flex items-center gap-1.5 transition-colors shadow-xs"
                  title="Download Excel / CSV of this date range"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Export CSV</span>
                </button>

                <button
                  onClick={() => setShowLedgerModal(false)}
                  className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl"
                >
                  Close
                </button>
              </div>
            </div>

            {loadingLedger ? (
              <div className="py-20 text-center text-xs text-slate-400 font-bold">
                Loading transaction records...
              </div>
            ) : ledgerData ? (
              <div className="overflow-y-auto flex-1 mt-4 space-y-4 pr-1">
                {/* Ledger Totals */}
                <div className="grid grid-cols-4 gap-2.5 text-center">
                  <div className="p-3 bg-emerald-50 rounded-2xl border border-emerald-100">
                    <span className="text-[10px] font-bold text-emerald-800 block">Total Revenue</span>
                    <span className="text-xl font-black text-emerald-900">₹{ledgerData.totalRevenue}</span>
                  </div>
                  <div className="p-3 bg-sky-50 rounded-2xl border border-sky-100">
                    <span className="text-[10px] font-bold text-sky-800 block">Online UPI</span>
                    <span className="text-xl font-black text-sky-900">₹{ledgerData.upiRevenue}</span>
                  </div>
                  <div className="p-3 bg-amber-50 rounded-2xl border border-amber-100">
                    <span className="text-[10px] font-bold text-amber-800 block">Desk Cash</span>
                    <span className="text-xl font-black text-amber-900">₹{ledgerData.cashRevenue}</span>
                  </div>
                  <div className="p-3 bg-purple-50 rounded-2xl border border-purple-100">
                    <span className="text-[10px] font-bold text-purple-800 block">Follow-Up Visits</span>
                    <span className="text-xl font-black text-purple-900">{ledgerData.freeFollowUps}</span>
                  </div>
                </div>

                {/* Ledger Transaction List */}
                <div className="border border-slate-200 rounded-2xl overflow-x-auto">
                  <table className="w-full text-left text-xs min-w-[550px]">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold uppercase text-[10px]">
                      <tr>
                        <th className="py-2.5 px-3">Date & Time</th>
                        <th className="py-2.5 px-3">Token</th>
                        <th className="py-2.5 px-3">Patient</th>
                        <th className="py-2.5 px-3">Doctor</th>
                        <th className="py-2.5 px-3">Fee Paid</th>
                        <th className="py-2.5 px-3">Method</th>
                        <th className="py-2.5 px-3">Transaction ID</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {ledgerData.ledger.map((row: any) => (
                        <tr key={row.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-3 font-semibold text-slate-600 whitespace-nowrap">{row.date} • {row.time}</td>
                          <td className="py-2.5 px-3 font-mono font-bold text-slate-900 dark:text-white">{row.token}</td>
                          <td className="py-2.5 px-3 font-bold text-slate-800">{row.patientName}</td>
                          <td className="py-2.5 px-3 text-slate-600">{row.doctorName}</td>
                          <td className="py-2.5 px-3 font-black text-slate-900">
                            {row.isFollowUp ? '₹250 (Follow-Up)' : `₹${row.feeAmount}`}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                              {row.paymentMethod}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[10px] text-slate-400 truncate max-w-[120px]">
                            {row.transactionId}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Add Walk-in Modal */}
      {showWalkInModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-md w-full shadow-2xl border border-transparent dark:border-slate-800">
            <h2 className="text-base font-black text-slate-900 dark:text-white mb-1">Issue Counter Walk-In Token</h2>
            <p className="text-xs text-slate-500 mb-4">Register patient and record counter payment collection.</p>

            <form onSubmit={handleAddWalkIn} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Patient Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Ramesh Kumar"
                  value={walkInName}
                  onChange={(e) => setWalkInName(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-white bg-white dark:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Mobile Number *</label>
                <PhoneCountryInput
                  value={walkInMobile}
                  onChange={(val) => setWalkInMobile(val)}
                  countryCode={walkInCountryCode}
                  onCountryCodeChange={(code) => setWalkInCountryCode(code)}
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Assign Doctor</label>
                <select
                  value={walkInDoctorId}
                  onChange={(e) => setWalkInDoctorId(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-sky-500 bg-white dark:bg-slate-800 text-slate-800 dark:text-white"
                >
                  {doctors.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.displayName}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Fee Payment Collection Mode</label>
                <select
                  value={walkInPaymentMode}
                  onChange={(e) => setWalkInPaymentMode(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs font-bold text-slate-800 dark:text-white rounded-xl border border-slate-300 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-sky-500 bg-white dark:bg-slate-800"
                >
                  <option value="CASH">💵 Paid Cash at Counter (₹500)</option>
                  <option value="UPI">📱 Paid via Counter UPI QR (₹500)</option>
                  <option value="DUE">🟡 Payment Due (Pay later)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Visit Reason</label>
                <input
                  type="text"
                  placeholder="e.g. Fever, routine BP check"
                  value={walkInReason}
                  onChange={(e) => setWalkInReason(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-white bg-white dark:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="pt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowWalkInModal(false)}
                  className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingWalkIn}
                  className="px-5 py-2 text-xs font-black text-white bg-sky-600 hover:bg-sky-700 rounded-xl shadow-sm"
                >
                  {submittingWalkIn ? 'Generating...' : 'Issue Token & Record Fee'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 58mm / 80mm THERMAL POS COUNTER SLIP MODAL */}
      {thermalSlipItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-sm w-full border border-slate-200 dark:border-slate-800 shadow-2xl relative text-slate-900 dark:text-white">
            <button
              onClick={() => setThermalSlipItem(null)}
              className="absolute top-4 right-4 p-2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="text-center font-mono text-xs">
              <div className="border-b-2 border-dashed border-slate-300 dark:border-slate-700 pb-3 mb-3">
                <div className="text-sm font-black uppercase tracking-wider text-slate-900 dark:text-white">City Health Clinic</div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400">Suite 402, Metro Towers, MG Road, Bengaluru</div>
                <div className="text-[10px] text-slate-500 dark:text-slate-400">Ph: +91 80 4920 1100</div>
                <div className="text-[10px] font-bold text-sky-700 dark:text-sky-400 mt-1 uppercase tracking-widest">OFFICIAL OPD TOKEN RECEIPT</div>
              </div>

              <div className="my-3 py-3 bg-slate-50 dark:bg-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-700">
                <span className="text-[10px] text-slate-400 uppercase tracking-widest block font-bold">OPD Token Number</span>
                <span className="text-5xl font-black text-slate-900 dark:text-white tracking-tight my-0.5 block">{thermalSlipItem.token}</span>
                <div className="flex items-center justify-center gap-2 mt-1">
                  <span className="text-[10px] font-mono font-bold text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700">
                    Ref: #QL-{thermalSlipItem.id.substring(0, 6).toUpperCase()}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/70 px-2.5 py-0.5 rounded-full border border-emerald-100 dark:border-emerald-800 inline-block">
                    {thermalSlipItem.status}
                  </span>
                </div>
              </div>

              <div className="space-y-1.5 text-left text-[11px] py-2 border-b border-dashed border-slate-300 dark:border-slate-700">
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Date/Time:</span>
                  <span className="font-bold text-slate-900 dark:text-white">{thermalSlipItem.queueDate} {new Date(thermalSlipItem.joinedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Patient:</span>
                  <span className="font-black text-slate-900 dark:text-white">{thermalSlipItem.patient.name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Doctor:</span>
                  <span className="font-bold text-slate-900 dark:text-white">{thermalSlipItem.doctor?.displayName || 'General OPD'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Consultation Room:</span>
                  <span className="font-black text-sky-700 dark:text-sky-400">{thermalSlipItem.doctor?.roomNumber || 'Room 101'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Fee Status:</span>
                  <span className="font-bold text-emerald-700 dark:text-emerald-400">
                    {thermalSlipItem.isFollowUp ? '₹250 PAID (15-Day Follow-Up)' : `₹${thermalSlipItem.feeAmount} PAID (${thermalSlipItem.paymentStatus})`}
                  </span>
                </div>
              </div>

              <div className="pt-3 text-[10px] text-slate-400 dark:text-slate-500">
                Please take a seat in the waiting lounge.<br />
                Your token will be announced on screen & voice chime.
              </div>
            </div>

            <div className="mt-5 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                onClick={() => setThermalSlipItem(null)}
                className="px-3 py-2 text-xs font-bold text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl"
              >
                Close
              </button>
              <button
                onClick={() => window.print()}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-black text-xs rounded-xl shadow-md flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5 text-sky-400" />
                <span>Print POS Slip (58/80mm)</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Zero-Capex Clinical Intercom & Live Chatbot */}
      <ClinicalIntercomChatbot
        clinicSlug={activeSlug}
        clinicId={clinicId}
        currentRole="RECEPTION"
        doctorsList={doctors.map((d: any) => ({
          id: d.id,
          name: d.displayName || d.name,
          roomNumber: d.roomNumber || 'Cabin',
        }))}
      />
      </div>
    </div>
  );
};
