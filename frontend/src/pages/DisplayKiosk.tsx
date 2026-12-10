import React, { useState, useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { socket, clinicalSyncChannel, startLivePolling } from '../utils/socket';
import { playClinicVoiceAnnouncement, playClinicChime, SpeechLanguageMode, ANNOUNCEMENT_LANGUAGES } from '../utils/audio';
import { API_BASE_URL } from '../config/api';
import {
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Clock,
  Bell,
  Building2,
  Globe,
  Sparkles,
  Stethoscope,
} from 'lucide-react';

interface DoctorInfo {
  id?: string;
  displayName: string;
  specialty?: string;
  roomNumber: string;
  active?: boolean;
}

interface DisplayData {
  clinic?: {
    id: string;
    name: string;
    slug: string;
    address: string;
    logoUrl?: string;
    openingHours?: string;
    doctors?: DoctorInfo[];
  };
  nowServing: Array<{
    id: string;
    token: string;
    status: string;
    calledAt?: string;
    doctorId?: string;
    doctor?: DoctorInfo;
    patient?: { name: string };
  }>;
  nextWaiting: Array<{
    id: string;
    token: string;
    doctorId?: string;
    doctor?: DoctorInfo;
  }>;
}

// Same list and wording the announcer uses (utils/audio.ts), so captions match what is spoken.
const WORLDWIDE_LANGUAGES: { code: SpeechLanguageMode; flag: string; label: string; subhead: string }[] =
  ANNOUNCEMENT_LANGUAGES.map((l) => ({
    code: l.code,
    flag: l.flag,
    label: l.code === 'en' ? 'Global English' : `${l.label} (${l.native})`,
    subhead: l.subhead,
  }));

export const DisplayKiosk: React.FC = () => {
  const { clinicId: routeClinicId, slug: routeSlug } = useParams<{ clinicId?: string; slug?: string }>();
  const clinicId = routeSlug || routeClinicId || 'city-health';
  const initialClinicName =
    clinicId === 'caremax-opd'
      ? 'Caremax OPD'
      : clinicId === 'city-health'
      ? 'City Health Multi-Specialty Hospital'
      : clinicId
          .split('-')
          .map((w: string) => (w.toLowerCase() === 'opd' ? 'OPD' : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
          .join(' ');

  const [data, setData] = useState<DisplayData>({
    clinic: {
      id: clinicId,
      name: initialClinicName,
      slug: clinicId,
      address: '',
      doctors: [],
    },
    nowServing: [],
    nextWaiting: [],
  });

  const [soundEnabled, setSoundEnabled] = useState(true);
  const [speechLang, setSpeechLang] = useState<SpeechLanguageMode>('hi');
  const [lastCalledToken, setLastCalledToken] = useState<string | null>(null);
  const [isAnnouncing, setIsAnnouncing] = useState(false);
  const [currentTime, setCurrentTime] = useState<string>('');
  const [currentDate, setCurrentDate] = useState<string>('');
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [selectedHeroCabin, setSelectedHeroCabin] = useState<string | null>(null);

  // References
  const lastAnnouncedTokenRef = useRef<string | null>(null);
  const initialLoadDoneRef = useRef(false);
  const soundEnabledRef = useRef(soundEnabled);
  const speechLangRef = useRef(speechLang);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  useEffect(() => {
    speechLangRef.current = speechLang;
  }, [speechLang]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    };
  }, []);

  // Unlock audio context on user gesture
  useEffect(() => {
    const handleGesture = () => {
      try {
        playClinicChime();
      } catch {}
      window.removeEventListener('click', handleGesture);
      window.removeEventListener('keydown', handleGesture);
      window.removeEventListener('touchstart', handleGesture);
    };
    window.addEventListener('click', handleGesture);
    window.addEventListener('keydown', handleGesture);
    window.addEventListener('touchstart', handleGesture);
    return () => {
      window.removeEventListener('click', handleGesture);
      window.removeEventListener('keydown', handleGesture);
      window.removeEventListener('touchstart', handleGesture);
    };
  }, []);

  // Clock
  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCurrentTime(
        now.toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        })
      );
      setCurrentDate(
        now.toLocaleDateString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        })
      );
    };
    updateTime();
    const timer = setInterval(updateTime, 1000);
    return () => clearInterval(timer);
  }, []);

  const triggerCallAnnouncement = (token: string, cabin: string, doctorName?: string) => {
    setLastCalledToken(token);
    setIsAnnouncing(true);
    setTimeout(() => setIsAnnouncing(false), 14000); // 14 seconds for 2 voice announcement rounds

    if (soundEnabledRef.current) {
      playClinicVoiceAnnouncement(
        token,
        cabin || 'Cabin 1',
        doctorName,
        speechLangRef.current,
        2
      );
    }
  };

  const fetchDisplayData = () => {
    fetch(`${API_BASE_URL}/api/v1/queue/clinics/${clinicId}/display`)
      .then((res) => res.json())
      .then((resData) => {
        let fallbackName = initialClinicName;
        let fallbackAddress = '';
        let fallbackLogo = '';
        try {
          const storedHospitals = JSON.parse(localStorage.getItem('queueless_registered_hospitals') || '{}');
          if (clinicId && storedHospitals[clinicId]) {
            fallbackName = storedHospitals[clinicId].name;
            fallbackAddress = storedHospitals[clinicId].address || fallbackAddress;
            fallbackLogo = storedHospitals[clinicId].logoUrl || '';
          }
          if (!fallbackLogo && clinicId) {
            fallbackLogo = localStorage.getItem('queueless_clinic_logo_' + clinicId) || '';
          }
        } catch (e) {}

        if (resData.success && resData.data) {
          const clinicObj = resData.data.clinic || {};
          const rawServing = resData.data.nowServing || [];
          // Only real data from the clinic: no invented doctors or tokens on a hospital TV.
          const normalizedNowServing = rawServing.map((item: any) => ({
            ...item,
            doctor: {
              roomNumber: item.doctor?.roomNumber || '',
              displayName: item.doctor?.displayName || '',
              specialty: item.doctor?.specialty || '',
            },
          }));

          const rawWaiting = resData.data.nextWaiting || [];
          const normalizedNextWaiting = rawWaiting.map((item: any) => ({ ...item, doctor: item.doctor || {} }));

          const topCalled = normalizedNowServing[0];

          // Automatic Call Announcement and Cabin Switching
          if (topCalled && topCalled.token) {
            const calledCabin = topCalled.doctor?.roomNumber || 'Cabin 1';
            if (initialLoadDoneRef.current && topCalled.token !== lastAnnouncedTokenRef.current) {
              lastAnnouncedTokenRef.current = topCalled.token;
              setSelectedHeroCabin(calledCabin);
              triggerCallAnnouncement(
                topCalled.token,
                calledCabin,
                topCalled.doctor?.displayName
              );
            } else if (!initialLoadDoneRef.current) {
              lastAnnouncedTokenRef.current = topCalled.token;
              setSelectedHeroCabin(calledCabin);
              initialLoadDoneRef.current = true;
            }
          }

          setData({
            clinic: {
              ...clinicObj,
              name: clinicObj.name || fallbackName,
              slug: clinicId,
              logoUrl: clinicObj.logoUrl || fallbackLogo,
            },
            nowServing: normalizedNowServing,
            nextWaiting: normalizedNextWaiting,
          });
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    fetchDisplayData();

    socket.emit('join_clinic', data.clinic?.id || clinicId);

    const onCalled = (callData: { token: string; roomNumber: string; doctorName?: string; patientName?: string }) => {
      lastAnnouncedTokenRef.current = callData.token;
      setSelectedHeroCabin(callData.roomNumber);
      triggerCallAnnouncement(callData.token, callData.roomNumber, callData.doctorName);
      fetchDisplayData();
    };

    socket.on('patient_called', onCalled);
    socket.on('queue_updated', () => fetchDisplayData());

    const onLocalMessage = (event: MessageEvent) => {
      if (event.data?.type === 'patient_called') {
        const callData = event.data.data;
        if (callData) {
          lastAnnouncedTokenRef.current = callData.token;
          setSelectedHeroCabin(callData.roomNumber || 'Cabin 1');
          triggerCallAnnouncement(callData.token, callData.roomNumber || 'Cabin 1', callData.doctorName);
          fetchDisplayData();
        }
      } else if (event.data?.type === 'queue_updated') {
        fetchDisplayData();
      }
    };
    if (clinicalSyncChannel) {
      clinicalSyncChannel.addEventListener('message', onLocalMessage);
    }

    const interval = startLivePolling(fetchDisplayData, 2500);
    return () => {
      socket.off('patient_called', onCalled);
      socket.off('queue_updated');
      if (clinicalSyncChannel) {
        clinicalSyncChannel.removeEventListener('message', onLocalMessage);
      }
      clearInterval(interval);
    };
  }, [clinicId, data.clinic?.id]);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  // Cabins come from the clinic's real doctors (up to 4). If no doctors are set up yet,
  // fall back to whatever is really being served.
  const realDoctors = ((data.clinic?.doctors || []) as any[]).filter((d) => d && d.active !== false).slice(0, 4);
  const cabinSources =
    realDoctors.length > 0
      ? realDoctors.map((d, idx) => ({
          id: d.id || `cabin-${idx + 1}`,
          cabinNumber: d.roomNumber || `Cabin ${idx + 1}`,
          displayName: d.displayName || '',
          specialty: d.specialty || '',
          doctorId: d.id as string | undefined,
        }))
      : data.nowServing.slice(0, 4).map((item: any, idx) => ({
          id: item.id || `cabin-${idx + 1}`,
          cabinNumber: item.doctor?.roomNumber || `Cabin ${idx + 1}`,
          displayName: item.doctor?.displayName || '',
          specialty: item.doctor?.specialty || '',
          doctorId: item.doctorId as string | undefined,
        }));

  const activeCabinsList = cabinSources.map((cab) => {
    const matchingServing: any = data.nowServing.find(
      (item: any) =>
        (cab.doctorId && item.doctorId === cab.doctorId) ||
        (item.doctor?.roomNumber || '').toLowerCase() === cab.cabinNumber.toLowerCase()
    );
    return {
      id: cab.id,
      cabinNumber: cab.cabinNumber,
      token: (matchingServing?.token as string | undefined) || null,
      doctorName: cab.displayName || matchingServing?.doctor?.displayName || '',
      specialty: cab.specialty || matchingServing?.doctor?.specialty || '',
      status: matchingServing?.status === 'CALLED' ? ('CALLING' as const) : matchingServing ? ('IN_CONSULTATION' as const) : ('READY' as const),
      patientName: matchingServing?.patient?.name,
    };
  });

  const heroCabin =
    activeCabinsList.find((c) => c.token && selectedHeroCabin && c.cabinNumber.toLowerCase() === selectedHeroCabin.toLowerCase()) ||
    activeCabinsList.find((c) => c.status === 'CALLING') ||
    activeCabinsList.find((c) => c.token) ||
    null;

  const handleTestVoice = (targetCabinNumber?: string) => {
    const target = targetCabinNumber
      ? activeCabinsList.find((c) => c.cabinNumber === targetCabinNumber)
      : heroCabin || activeCabinsList[0];
    const testToken = target?.token || 'A-001'; // sound test only
    const testCabin = target?.cabinNumber || 'Cabin 1';
    setSelectedHeroCabin(testCabin);
    triggerCallAnnouncement(testToken, testCabin, target?.doctorName);
  };

  const primaryServing = {
    token: heroCabin?.token || null,
    doctor: {
      roomNumber: heroCabin?.cabinNumber || '',
      displayName: heroCabin?.doctorName || '',
      specialty: heroCabin?.specialty || '',
    },
  };

  const activeLangConfig =
    WORLDWIDE_LANGUAGES.find((l) => l.code === speechLang) || WORLDWIDE_LANGUAGES[0];

  return (
    <div className="h-screen max-h-screen w-screen overflow-hidden bg-slate-950 text-white flex flex-col justify-between p-4 sm:p-6 lg:p-8 select-none relative font-sans">
      {/* Subtle soft ambient glow for high-end OLED display */}
      <div className="absolute top-1/4 left-1/3 w-[600px] h-[600px] bg-emerald-500/8 rounded-full blur-[180px] pointer-events-none"></div>
      <div className="absolute bottom-1/4 right-1/4 w-[500px] h-[500px] bg-sky-500/8 rounded-full blur-[180px] pointer-events-none"></div>

      {/* ========================================================================= */}
      {/* 1. CLEAN TOP HEADER (MINIMALIST & SPACIOUS) */}
      {/* ========================================================================= */}
      <header className="relative z-10 flex items-center justify-between gap-4 pb-4 border-b border-slate-800/60 shrink-0 w-full max-w-[1700px] mx-auto">
        {/* Left: Clean Brand */}
        <div className="flex items-center gap-3.5 min-w-0">
          {data.clinic?.logoUrl ? (
            <img
              src={data.clinic.logoUrl}
              alt={data.clinic.name}
              className="w-11 h-11 rounded-2xl shadow-md border border-slate-700/80 object-contain p-1.5 bg-white shrink-0"
            />
          ) : (
            <div className="w-11 h-11 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center text-emerald-400 shadow-md shrink-0">
              <Building2 className="w-6 h-6" />
            </div>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h1 className="text-lg sm:text-2xl font-black tracking-tight text-white uppercase truncate">
                {data.clinic?.name || 'Caremax OPD'}
              </h1>
              <span className="flex h-2.5 w-2.5 relative shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"></span>
              </span>
            </div>
            <p className="text-xs text-slate-400 font-medium truncate">
              {data.clinic?.address || 'Suite 402, Metro Healthcare Towers, MG Road'}
            </p>
          </div>
        </div>

        {/* Right: Clean Controls */}
        <div className="flex items-center gap-3 shrink-0">
          {/* Language Selector */}
          <div className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900/80 border border-slate-800 rounded-xl text-xs font-semibold text-slate-300">
            <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <select
              aria-label="Speech Language Mode"
              value={speechLang}
              onChange={(e) => setSpeechLang(e.target.value as SpeechLanguageMode)}
              className="bg-transparent text-white font-bold cursor-pointer focus:outline-none text-xs pr-1"
            >
              {WORLDWIDE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code} className="bg-slate-900 text-white font-semibold">
                  {lang.flag} {lang.label}
                </option>
              ))}
            </select>
          </div>

          {/* Clock */}
          <div className="px-3.5 py-1.5 bg-slate-900/80 border border-slate-800 rounded-xl text-right">
            <div className="text-base font-mono font-bold text-white tracking-wider leading-none">
              {currentTime || '--:--'}
            </div>
            <div className="text-[10px] text-slate-400 font-medium mt-0.5">
              {currentDate || 'Today'}
            </div>
          </div>

          {/* Quick Cabin Test Announcements */}
          <div className="hidden xl:flex items-center gap-1 bg-slate-900/90 border border-slate-800 rounded-xl p-1 text-[11px] font-bold">
            <span className="text-slate-400 px-2 flex items-center gap-1">
              <Volume2 className="w-3.5 h-3.5 text-emerald-400" /> Test Sound:
            </span>
            {activeCabinsList.map((c) => (
              <button
                key={c.id}
                onClick={() => handleTestVoice(c.cabinNumber)}
                className={`px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
                  heroCabin?.cabinNumber === c.cabinNumber
                    ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-500/50 shadow-xs'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
                title={`Announce ${c.cabinNumber} (${c.token}) in English + Hindi`}
              >
                {c.cabinNumber}
              </button>
            ))}
          </div>

          {/* Test Sound Button (for smaller screens) */}
          <button
            onClick={() => handleTestVoice()}
            className="xl:hidden px-3 py-2 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 hover:text-white rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer active:scale-95"
            title="Test Current Cabin Sound"
          >
            <Volume2 className="w-4 h-4 text-emerald-400" />
            <span className="hidden sm:inline">Test Sound</span>
          </button>

          {/* Sound Toggle */}
          <button
            onClick={() => {
              setSoundEnabled(!soundEnabled);
              if (!soundEnabled) playClinicChime();
            }}
            className="p-2 bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-xl text-slate-300 transition-colors cursor-pointer"
            title={soundEnabled ? 'Mute' : 'Unmute'}
          >
            {soundEnabled ? (
              <Volume2 className="w-4 h-4 text-emerald-400" />
            ) : (
              <VolumeX className="w-4 h-4 text-rose-400" />
            )}
          </button>

          {/* Fullscreen */}
          <button
            onClick={toggleFullscreen}
            className="p-2 bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-xl text-slate-300 hover:text-white transition-colors cursor-pointer"
            title="Toggle Fullscreen"
          >
            {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* ========================================================================= */}
      {/* 2. MAIN CENTER HERO & 4-CABIN GRID (CLEAN, SPACIOUS, REAL-TIME MULTI-CABIN) */}
      {/* ========================================================================= */}
      <main className="flex-1 min-h-0 flex flex-col justify-center py-3 sm:py-5 relative z-10 w-full max-w-[1700px] mx-auto overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6 h-full items-stretch">
          
          {/* ===================================================================== */}
          {/* LEFT SECTION (7 COLS): HERO NOW CALLING (Clean, High Contrast) */}
          {/* ===================================================================== */}
          <div className="lg:col-span-7 min-h-[25rem] lg:min-h-0 flex flex-col justify-between bg-slate-900/50 border border-slate-800/80 rounded-3xl p-6 sm:p-8 shadow-xl relative overflow-hidden backdrop-blur-md">
            {/* Soft Green Top Stripe */}
            <div className="absolute top-0 left-0 right-0 h-1 bg-emerald-500/80"></div>

            {/* Now Calling Status Pill */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 px-4 py-1.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 rounded-full text-xs sm:text-sm font-bold uppercase tracking-wider">
                <Bell className="w-4 h-4 text-emerald-400 animate-bounce" />
                <span>NOW CALLING • {activeLangConfig.subhead}</span>
              </div>
              <span className="text-[11px] font-mono text-slate-400 font-bold uppercase">
                Patient: Verified
              </span>
            </div>

            {/* Giant Clean Token (Uncluttered, High Contrast) */}
            <div className="my-auto text-center py-4 sm:py-8">
              <div className="text-8xl sm:text-9xl md:text-[10rem] xl:text-[11.5rem] font-black font-mono tracking-tight text-emerald-400 drop-shadow-[0_0_80px_rgba(52,211,153,0.3)] leading-none select-all transition-transform hover:scale-102">
                {primaryServing.token || '—'}
              </div>
              {!primaryServing.token && (
                <div className="mt-4 text-base sm:text-lg font-semibold text-slate-400">
                  Waiting for the next patient to be called
                </div>
              )}
            </div>

            {/* Destination Suite & Doctor (Generous Padding, Clear Typography) */}
            <div className="pt-5 border-t border-slate-800/80 flex items-center justify-between flex-wrap gap-4">
              <div>
                <div className="text-xs uppercase tracking-widest text-slate-400 font-bold mb-1">
                  Please Proceed To
                </div>
                <div className="text-4xl sm:text-5xl font-black text-white tracking-tight flex items-center gap-3">
                  <span>{primaryServing.doctor.roomNumber || 'Reception'}</span>
                  {primaryServing.token && (
                    <span className="text-xs font-bold uppercase px-2.5 py-1 bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 rounded-full">
                      Door Open
                    </span>
                  )}
                </div>
              </div>

              <div className="text-right">
                <div className="text-lg sm:text-2xl font-bold text-white">
                  {primaryServing.doctor.displayName}
                </div>
                {primaryServing.doctor.specialty && (
                  <div className="text-sm sm:text-base text-emerald-400 font-medium mt-0.5">
                    {primaryServing.doctor.specialty}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* ===================================================================== */}
          {/* RIGHT SECTION (5 COLS): 4-CABIN GRID + UP NEXT QUEUE */}
          {/* ===================================================================== */}
          <div className="lg:col-span-5 flex flex-col justify-between gap-4 h-full">
            
            {/* 1. OPD CONSULTATION CABINS (Live 4-Cabin Grid) */}
            <div className="flex-1 min-h-0 bg-slate-900/50 border border-slate-800/80 rounded-3xl p-4 sm:p-5 shadow-xl backdrop-blur-md flex flex-col justify-between">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800/70">
                <div className="flex items-center gap-2 text-slate-200 font-bold text-xs sm:text-sm tracking-wider uppercase">
                  <Stethoscope className="w-4 h-4 text-emerald-400" />
                  <span>OPD Consultation Cabins</span>
                </div>
                <span className="text-[10px] font-extrabold uppercase px-2.5 py-0.5 bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 rounded-full">
                  Live Cabins
                </span>
              </div>

              {/* 2x2 Grid of Cabins */}
              <div className="grid grid-cols-2 gap-3 my-auto py-2">
                {activeCabinsList.length === 0 && (
                  <div className="col-span-2 py-6 text-center text-sm text-slate-400">
                    Cabins appear here once doctors are added in the Hospital Admin.
                  </div>
                )}
                {activeCabinsList.map((c) => {
                  const isCurrentHero = heroCabin?.cabinNumber === c.cabinNumber;
                  return (
                    <div
                      key={c.id}
                      onClick={() => handleTestVoice(c.cabinNumber)}
                      className={`p-3 sm:p-3.5 rounded-2xl border transition-all cursor-pointer relative overflow-hidden group ${
                        isCurrentHero
                          ? 'bg-emerald-950/40 border-emerald-500/80 shadow-[0_0_25px_rgba(16,185,129,0.18)] scale-102 ring-1 ring-emerald-500/40'
                          : 'bg-slate-950/60 border-slate-800/80 hover:border-slate-700 hover:bg-slate-900/60'
                      }`}
                      title={`Click to switch & announce ${c.cabinNumber}`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-black uppercase text-slate-400 tracking-wider">
                          {c.cabinNumber}
                        </span>
                        <span
                          className={`text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-full flex items-center gap-1 ${
                            isCurrentHero
                              ? 'bg-emerald-500 text-slate-950 animate-pulse font-black'
                              : 'bg-slate-800 text-slate-300'
                          }`}
                        >
                          {isCurrentHero && <span className="w-1.5 h-1.5 rounded-full bg-slate-950"></span>}
                          {isCurrentHero ? 'Calling' : c.token ? 'In consult' : 'Ready'}
                        </span>
                      </div>

                      <div className="my-1.5 text-2xl sm:text-3xl font-black font-mono text-emerald-400 tracking-tight leading-none">
                        {c.token || '—'}
                      </div>

                      <div className="text-xs font-bold text-white truncate">
                        {c.doctorName ? c.doctorName.split(',')[0] : c.cabinNumber}
                      </div>
                      <div className="text-[10px] text-slate-400 font-medium truncate mt-0.5">
                        {c.specialty}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="pt-2 border-t border-slate-800/70 flex items-center justify-between text-[11px] text-slate-400">
                <span className="flex items-center gap-1">
                  <Volume2 className="w-3 h-3 text-sky-400" /> Click any cabin to speak & view
                </span>
                <span className="text-emerald-400 font-bold">Bilingual Voice ON</span>
              </div>
            </div>

            {/* 2. UPCOMING PATIENTS (NEXT IN LINE) */}
            <div className="bg-slate-900/50 border border-slate-800/80 rounded-3xl p-4 sm:p-5 shadow-xl backdrop-blur-md">
              <div className="flex items-center justify-between pb-2.5 border-b border-slate-800/70">
                <div className="flex items-center gap-2 text-slate-200 font-bold text-xs sm:text-sm tracking-wider uppercase">
                  <Clock className="w-4 h-4 text-sky-400" />
                  <span>Upcoming Patients (Next In Line)</span>
                </div>
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                  Please Prepare
                </span>
              </div>

              {/* 4 Cards in clean 4-column horizontal grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mt-3">
                {data.nextWaiting.length === 0 && (
                  <div className="col-span-2 sm:col-span-4 py-4 text-center text-sm text-slate-400">
                    No one is waiting right now.
                  </div>
                )}
                {data.nextWaiting.slice(0, 4).map((item, idx) => (
                  <div
                    key={item.id}
                    className="p-2.5 bg-slate-950/60 border border-slate-800/70 rounded-2xl flex flex-col justify-between hover:border-slate-700 transition-colors"
                  >
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="font-bold text-slate-500 uppercase">#{idx + 1}</span>
                      <span className="font-bold text-slate-300">
                        {item.doctor?.roomNumber || `Cabin ${(idx % 4) + 1}`}
                      </span>
                    </div>

                    <div className="my-1 text-xl sm:text-2xl font-black font-mono text-sky-400 leading-tight">
                      {item.token}
                    </div>

                    <div className="text-[10px] text-slate-400 truncate">
                      {item.doctor?.displayName ? item.doctor.displayName.split(',')[0] : 'Consultant'}
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 pt-2 border-t border-slate-800/70 text-center text-[11px] text-slate-400 font-medium">
                Tokens are called in order with a chime
              </div>
            </div>

          </div>

        </div>
      </main>

      {/* ========================================================================= */}
      {/* 3. CLEAN BOTTOM NOTICE (MINIMALIST SINGLE-LINE BANNER) */}
      {/* ========================================================================= */}
      <footer className="relative z-10 pt-3 shrink-0 w-full max-w-[1700px] mx-auto border-t border-slate-800/60">
        <div className="flex items-center justify-between text-xs text-slate-400 px-1">
          <div className="flex items-center gap-2 truncate">
            <Sparkles className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="truncate">
              Welcome to {data.clinic?.name || 'Caremax OPD'} • Please proceed to your designated cabin when called • Queueless Healthcare OS
            </span>
          </div>

          <div className="hidden sm:flex items-center gap-2 text-slate-500 font-mono text-[11px] shrink-0">
            <span>Standard OPD Hours: 08:30 AM – 08:30 PM</span>
          </div>
        </div>
      </footer>
    </div>
  );
};
