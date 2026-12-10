import React, { useEffect, useRef, useState } from 'react';
import { Smartphone, Monitor, Stethoscope, Tv, Check, Play, RotateCcw, BellRing, QrCode, Volume2 } from 'lucide-react';
import {
  playClinicVoiceAnnouncement,
  stopClinicVoice,
  buildAnnouncementText,
  voiceAvailableFor,
  ANNOUNCEMENT_LANGUAGES,
  SpeechLanguageMode,
} from '../utils/audio';

/**
 * "How it works" demo for the landing page. Runs only in the visitor's browser with sample data:
 * a patient checks in on their phone, the reception desk confirms, the doctor taps Call next,
 * and the lobby TV and the patient's phone update together. No network calls.
 */

type Status = 'NONE' | 'PENDING' | 'WAITING' | 'CALLED';
type Step = 0 | 1 | 2 | 3 | 4; // 0 = start, 4 = done

const OTHERS = [
  { token: 'A-101', name: 'Riya S.', status: 'WAITING' as Status },
  { token: 'A-102', name: 'Kabir M.', status: 'WAITING' as Status },
];
const MY_TOKEN = 'A-103';

// Start in the visitor's own language when we support it (en-IN visitors hear English + Hindi).
function defaultLanguage(): SpeechLanguageMode {
  if (typeof navigator === 'undefined') return 'hi';
  const tag = (navigator.language || 'en').toLowerCase();
  const base = tag.split('-')[0] as SpeechLanguageMode;
  if (base !== 'en' && ANNOUNCEMENT_LANGUAGES.some((l) => l.code === base)) return base;
  if (tag === 'en-in') return 'hi';
  return 'en';
}

const STEPS = [
  { icon: QrCode, short: 'Scan QR', title: 'Patient scans the QR', body: 'No app, no line. They get a token on their phone in seconds.' },
  { icon: Monitor, short: 'Reception', title: 'Reception confirms', body: 'Paid online or at the desk: one tap and they join the queue.' },
  { icon: Stethoscope, short: 'Call next', title: 'Doctor taps Call next', body: 'The next patient in line is called from the cabin.' },
  { icon: Tv, short: 'Live TV', title: 'TV and phone update', body: 'Chime, spoken token and the number on the lobby TV, and a "your turn" alert on the phone.' },
];

export const LiveFlowDemo: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const [step, setStep] = useState<Step>(0);
  const [mine, setMine] = useState<Status>('NONE');
  const [queue, setQueue] = useState(OTHERS);
  const [calledToken, setCalledToken] = useState<string | null>(null);
  const [autoPlay, setAutoPlay] = useState(false);
  const [lang, setLang] = useState<SpeechLanguageMode>(defaultLanguage);
  const [, setVoicesReady] = useState(0);
  const timers = useRef<number[]>([]);
  const langRef = useRef(lang);
  langRef.current = lang;

  // Voices load asynchronously: re-render once they arrive so the "no voice" note is accurate.
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const bump = () => setVoicesReady((n) => n + 1);
    window.speechSynthesis.addEventListener?.('voiceschanged', bump);
    return () => window.speechSynthesis.removeEventListener?.('voiceschanged', bump);
  }, []);

  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  useEffect(() => clearTimers, []);

  // Chime + spoken announcement in English and the chosen language, same as the real lobby TV.
  const announce = () => playClinicVoiceAnnouncement(MY_TOKEN, 'Cabin 1', undefined, langRef.current);
  const words = buildAnnouncementText(MY_TOKEN, 'Cabin 1', undefined, lang);
  const langInfo = ANNOUNCEMENT_LANGUAGES.find((l) => l.code === lang) || ANNOUNCEMENT_LANGUAGES[0];
  const hasVoice = voiceAvailableFor(lang);

  const reset = () => {
    clearTimers();
    try {
      stopClinicVoice();
    } catch {}
    setAutoPlay(false);
    setStep(0);
    setMine('NONE');
    setQueue(OTHERS);
    setCalledToken(null);
  };

  const checkIn = () => {
    if (step !== 0) return;
    setMine('PENDING');
    setStep(1);
  };
  const confirm = () => {
    if (step !== 1) return;
    setMine('WAITING');
    // In the demo, the two earlier patients have already been seen.
    setQueue([]);
    setStep(2);
  };
  const callNext = () => {
    if (step !== 2) return;
    setMine('CALLED');
    setCalledToken(MY_TOKEN);
    setStep(4);
    try {
      announce();
    } catch {}
  };

  const play = () => {
    reset();
    setAutoPlay(true);
    const at = (ms: number, fn: () => void) => timers.current.push(window.setTimeout(fn, ms));
    at(600, () => {
      setMine('PENDING');
      setStep(1);
    });
    at(2600, () => {
      setMine('WAITING');
      setQueue([]);
      setStep(2);
    });
    at(4800, () => {
      setMine('CALLED');
      setCalledToken(MY_TOKEN);
      setStep(4);
      try {
        announce();
      } catch {}
    });
    at(5200, () => setAutoPlay(false));
  };

  // Which screen the visitor should touch next.
  const focus: 'phone' | 'desk' | 'doctor' | 'tv' | null =
    autoPlay ? null : step === 0 ? 'phone' : step === 1 ? 'desk' : step === 2 ? 'doctor' : null;
  const activeStepIndex = step === 4 ? 3 : step;

  const ring = (key: string) =>
    focus === key
      ? 'ring-2 ring-blue-500 ring-offset-2 ring-offset-white dark:ring-offset-slate-900'
      : 'ring-1 ring-slate-200 dark:ring-slate-700';

  const TapHint = ({ show }: { show: boolean }) =>
    show ? (
      <span className="absolute -top-2.5 right-2 px-2 py-0.5 rounded-full bg-blue-600 text-white text-[10px] font-bold shadow-sm animate-pulse">
        Tap here
      </span>
    ) : null;

  const waitingList = [
    ...queue,
    ...(mine === 'PENDING' || mine === 'WAITING' ? [{ token: MY_TOKEN, name: 'You', status: mine }] : []),
  ];

  return (
    <section
      id="how-it-works-demo"
      aria-label="How Queueless works, interactive demo"
      className={
        embedded
          ? 'scroll-mt-24 rounded-[28px] sm:rounded-[36px] bg-white dark:bg-slate-900 ring-1 ring-slate-200/80 dark:ring-slate-800 shadow-sm px-3 py-7 sm:p-8 text-left'
          : 'scroll-mt-24 py-10 sm:py-16 px-3 sm:px-6 bg-white dark:bg-slate-900 border-y border-slate-200/80 dark:border-slate-800'
      }
    >
      <div className="max-w-6xl mx-auto">
        <div className="text-center max-w-2xl mx-auto px-1">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 text-[11px] font-bold">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-600" />
            Try it: interactive demo
          </span>
          <h2 className="mt-3 text-[28px] sm:text-[40px] leading-[1.05] font-black tracking-tight text-slate-900 dark:text-white">
            One tap in the cabin.{' '}
            <span className="font-light italic text-blue-600 dark:text-blue-400">Every screen knows.</span>
          </h2>
          <p className="mt-3 text-sm sm:text-base text-slate-600 dark:text-slate-300">
            Tap through a patient's visit yourself, or press play. This runs in your browser with sample data.
          </p>
          <div className="mt-5 grid grid-cols-[1.35fr_1fr] sm:flex sm:flex-wrap items-center justify-center gap-2 max-w-[400px] sm:max-w-none mx-auto">
            <button
              type="button"
              onClick={play}
              className="min-h-[44px] px-3 sm:px-5 justify-center whitespace-nowrap rounded-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-bold inline-flex items-center gap-2 active:scale-95 transition-transform"
            >
              <span className="w-6 h-6 rounded-full bg-blue-500 text-white inline-flex items-center justify-center">
                <Play className="w-3.5 h-3.5 fill-white" />
              </span>
              <span className="sm:hidden">Play the visit</span>
              <span className="hidden sm:inline">Play the whole visit</span>
            </button>
            <button
              type="button"
              onClick={reset}
              className="min-h-[44px] px-3 sm:px-4 justify-center whitespace-nowrap rounded-full bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm font-semibold inline-flex items-center gap-2 active:scale-95 transition-transform"
            >
              <RotateCcw className="w-4 h-4" />
              Start over
            </button>
          </div>
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] sm:flex sm:flex-wrap items-center justify-center gap-2 max-w-[400px] sm:max-w-none mx-auto">
            <label htmlFor="demo-voice-lang" className="sr-only sm:not-sr-only text-[12px] font-semibold text-slate-500 dark:text-slate-400">
              TV voice
            </label>
            <select
              id="demo-voice-lang"
              value={lang}
              onChange={(e) => setLang(e.target.value as SpeechLanguageMode)}
              className="min-h-[40px] w-full sm:w-auto min-w-0 sm:max-w-[260px] pl-3 pr-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-[13px] font-semibold border-0 focus:ring-2 focus:ring-blue-500 cursor-pointer"
            >
              {ANNOUNCEMENT_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.flag} {l.code === 'en' ? 'English only' : `${l.label} · ${l.native}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={announce}
              aria-label="Hear the announcement"
              className="min-h-[40px] px-3.5 whitespace-nowrap rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[13px] font-bold inline-flex items-center gap-1.5 active:scale-95 transition-transform"
            >
              <Volume2 className="w-4 h-4" /> Hear it
            </button>
          </div>
          {!hasVoice && (
            <p className="mt-2 text-[11.5px] text-amber-700 dark:text-amber-300">
              This device has no {langInfo.native} voice installed, so it will speak English only. Lobby TVs can add it in their system settings.
            </p>
          )}
        </div>

        <div className="mt-8 grid lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)] gap-5 lg:gap-8 items-start">
          {/* Steps */}
          <ol className="grid grid-cols-4 lg:grid-cols-1 gap-1.5 sm:gap-2.5">
            {STEPS.map((s, i) => {
              const done = step === 4 ? true : i < activeStepIndex;
              const active = step !== 4 && i === activeStepIndex;
              const Icon = s.icon;
              return (
                <li
                  key={s.title}
                  aria-current={active ? 'step' : undefined}
                  className={`rounded-2xl px-1.5 py-2.5 sm:p-3 lg:p-4 transition-colors ${
                    active
                      ? 'bg-blue-600 text-white'
                      : done
                      ? 'bg-blue-50 dark:bg-blue-950/50 text-slate-800 dark:text-slate-100'
                      : 'bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  <div className="flex flex-col lg:flex-row items-center gap-1.5 lg:gap-2 text-center lg:text-left">
                    <span
                      className={`w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0 ${
                        active ? 'bg-white/20' : done ? 'bg-blue-600 text-white' : 'bg-white dark:bg-slate-900'
                      }`}
                    >
                      {done ? <Check className="w-4 h-4" /> : <Icon className="w-3.5 h-3.5" />}
                    </span>
                    <span className="lg:hidden text-[11px] sm:text-[13px] font-bold leading-tight whitespace-nowrap">{s.short}</span>
                    <span className="hidden lg:inline text-sm font-bold leading-tight">{s.title}</span>
                  </div>
                  <p
                    className={`mt-1.5 text-xs leading-snug hidden lg:block ${active ? 'text-blue-50' : 'text-slate-500 dark:text-slate-400'}`}
                  >
                    {s.body}
                  </p>
                </li>
              );
            })}
          </ol>
          {/* Phones/tablets: the active step's explanation sits under the one-line stepper. */}
          <p className="lg:hidden -mt-2 text-center text-[12.5px] leading-snug text-slate-600 dark:text-slate-300 min-h-[2.5em]" aria-live="polite">
            {step === 4
              ? 'Done. Every screen updated at the same moment.'
              : STEPS[activeStepIndex]?.body}
          </p>

          {/* Screens */}
          <div className="grid grid-cols-2 gap-2 min-[360px]:gap-3 sm:gap-4">
            {/* Patient phone */}
            <div className={`relative rounded-3xl bg-slate-50 dark:bg-slate-800/70 p-2 min-[360px]:p-3 sm:p-4 transition-shadow ${ring('phone')}`}>
              <TapHint show={focus === 'phone'} />
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                <Smartphone className="w-3.5 h-3.5" /> Patient's phone
              </div>
              <div className="mt-2.5 rounded-2xl bg-white dark:bg-slate-900 p-3 min-h-[150px] flex flex-col">
                {mine === 'NONE' ? (
                  <>
                    <p className="text-[12px] font-bold text-slate-900 dark:text-white">City Clinic check-in</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Scanned the QR at the entrance</p>
                    <button
                      type="button"
                      onClick={checkIn}
                      disabled={autoPlay}
                      className="mt-auto min-h-[40px] w-full rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[12px] font-bold active:scale-95 transition-transform disabled:opacity-60"
                    >
                      Get my token
                    </button>
                  </>
                ) : (
                  <>
                    <p className="text-[10px] uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400">Your token</p>
                    <p className="text-[28px] min-[360px]:text-[34px] sm:text-[40px] whitespace-nowrap leading-none font-black italic tracking-tight text-slate-900 dark:text-white mt-1 tabular-nums">
                      {MY_TOKEN}
                    </p>
                    <div className="mt-auto pt-2">
                      {mine === 'CALLED' ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 text-[11px] font-bold">
                          <BellRing className="w-3.5 h-3.5" /> Your turn: Cabin 1
                        </span>
                      ) : mine === 'WAITING' ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-200 text-[11px] font-bold">
                          <span className="w-1.5 h-1.5 rounded-full bg-blue-600 animate-pulse" /> You're next
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[11px] font-bold">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500" /> Pay at desk
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Reception */}
            <div className={`relative rounded-3xl bg-slate-50 dark:bg-slate-800/70 p-2 min-[360px]:p-3 sm:p-4 transition-shadow ${ring('desk')}`}>
              <TapHint show={focus === 'desk'} />
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                <Monitor className="w-3.5 h-3.5" /> Reception desk
              </div>
              <div className="mt-2.5 rounded-2xl bg-white dark:bg-slate-900 p-1.5 min-[360px]:p-2.5 min-h-[150px] space-y-1.5">
                {waitingList.length === 0 && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 p-1">Nobody waiting.</p>
                )}
                {waitingList.map((row) => (
                  <div key={row.token} className="flex items-center gap-1.5 rounded-xl bg-slate-50 dark:bg-slate-800 px-1.5 min-[360px]:px-2 py-1.5">
                    <span className="text-[12px] font-black tabular-nums whitespace-nowrap text-slate-900 dark:text-white">{row.token}</span>
                    <span className="hidden sm:inline text-[11px] text-slate-500 dark:text-slate-400 truncate min-w-0">{row.name}</span>
                    <span className="flex-1" />
                    {row.status === 'PENDING' ? (
                      <button
                        type="button"
                        onClick={confirm}
                        disabled={autoPlay}
                        className="min-h-[32px] px-2 whitespace-nowrap rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold shrink-0 active:scale-95 transition-transform disabled:opacity-60"
                      >
                        Confirm
                      </button>
                    ) : (
                      <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 shrink-0 whitespace-nowrap inline-flex items-center gap-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                        <span className="sr-only min-[360px]:not-sr-only">In queue</span>
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Doctor */}
            <div className={`relative rounded-3xl bg-slate-50 dark:bg-slate-800/70 p-2 min-[360px]:p-3 sm:p-4 transition-shadow ${ring('doctor')}`}>
              <TapHint show={focus === 'doctor'} />
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                <Stethoscope className="w-3.5 h-3.5" /> Doctor, Cabin 1
              </div>
              <div className="mt-2.5 rounded-2xl bg-white dark:bg-slate-900 p-3 min-h-[150px] flex flex-col">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Next in line</p>
                <p className="text-[22px] font-black italic tracking-tight tabular-nums text-slate-900 dark:text-white">
                  {mine === 'WAITING' ? MY_TOKEN : mine === 'CALLED' ? '—' : queue[0]?.token || '—'}
                </p>
                <button
                  type="button"
                  onClick={callNext}
                  disabled={autoPlay || step !== 2}
                  className="mt-auto min-h-[40px] w-full rounded-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-[12px] font-bold inline-flex items-center justify-center gap-1.5 active:scale-95 transition-transform disabled:opacity-40"
                >
                  <BellRing className="w-3.5 h-3.5" /> Call next
                </button>
              </div>
            </div>

            {/* Lobby TV */}
            <div className={`relative rounded-3xl bg-slate-900 dark:bg-black p-2 min-[360px]:p-3 sm:p-4 transition-shadow ${ring('tv')}`}>
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
                <Tv className="w-3.5 h-3.5" /> Lobby TV
              </div>
              <div className="mt-2.5 rounded-2xl bg-slate-800/80 p-3 min-h-[150px] flex flex-col" aria-live="polite">
                <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400">Now calling</p>
                <p
                  key={calledToken || 'none'}
                  className={`text-[28px] min-[360px]:text-[34px] sm:text-[44px] whitespace-nowrap leading-none font-black italic tracking-tight tabular-nums mt-1 ${
                    calledToken ? 'text-emerald-400' : 'text-slate-600'
                  }`}
                >
                  {calledToken || '—'}
                </p>
                <div className="mt-auto pt-2 space-y-0.5">
                  {calledToken ? (
                    <>
                      <p className="text-[11px] text-slate-200 leading-snug">{words.displayEnglish}</p>
                      {lang !== 'en' && (
                        <p dir="auto" className="text-[11px] text-emerald-300/90 leading-snug">
                          {words.displaySecondary}
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-[11px] text-slate-300">Waiting for the doctor</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        <p className="mt-5 text-center text-[12px] text-slate-500 dark:text-slate-400">
          {step === 4
            ? 'That is the whole visit. In a real clinic these are four different devices, kept in sync over a live connection.'
            : 'Sample data only. Nothing you tap here is sent anywhere.'}
        </p>
      </div>
    </section>
  );
};

export default LiveFlowDemo;
