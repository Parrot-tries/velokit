"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from "react";
import { PAD_REGISTRY, type DrumPadId, type Hand } from "@velokit/chart-schema";
import type { TimingGrade } from "@/engine/HitDetector";

export interface DrumKitHandle {
  /** Recoils the pad, flashes its glow, and updates the sticking badge. */
  pulse(pad: DrumPadId, judgment?: TimingGrade, hand?: Hand): void;
  /** Opens or closes the hi-hat visual (also chokes the open-hat voice in the synth). */
  setOpenHat(open: boolean): void;
}

export interface DrumKitSvgProps {
  onTrigger: (pad: DrumPadId, velocity?: number) => void;
  keyHints?: Partial<Record<DrumPadId, string>>;
  activePad?: DrumPadId | null;
}

interface StickBadge {
  pad: DrumPadId;
  hand: Hand;
  grade: TimingGrade | null;
  nonce: number;
}

const GRADE_LABEL: Record<TimingGrade, string> = {
  perfect: "PERFECT",
  great: "GREAT",
  good: "GOOD",
  miss: "MISS",
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Spatial SVG drum kit: kick center-low, snare center, hi-hat left, rack/floor toms
 * arcing right, crashes high-left/high-right, ride mid-right. Every pad is a focusable
 * button; recoil and glow animations are driven imperatively through the Web Animations
 * API so no React state updates happen per animation frame.
 */
export const DrumKitSvg = forwardRef(function DrumKitSvg(
  { onTrigger, keyHints = {}, activePad = null }: DrumKitSvgProps,
  ref: Ref<DrumKitHandle>,
) {
  const padRefs = useRef<Partial<Record<DrumPadId, SVGGElement | null>>>({});
  const hiHatTopRef = useRef<SVGGElement | null>(null);
  const [hiHatOpen, setHiHatOpenState] = useState(false);
  const [badge, setBadge] = useState<StickBadge | null>(null);
  const badgeNonce = useRef(0);

  const applyOpenHat = (open: boolean): void => {
    setHiHatOpenState((previous) => (previous === open ? previous : open));
    const node = hiHatTopRef.current;
    if (node) {
      node.style.transform = open ? "translateY(-14px)" : "translateY(0px)";
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      setOpenHat(open) {
        applyOpenHat(open);
      },
      pulse(pad, judgment, hand) {
        const element = padRefs.current[pad];
        if (element && !prefersReducedMotion()) {
          element.animate(
            [
              { transform: "translateY(0px) scale(1)" },
              { transform: "translateY(7px) scale(0.955)" },
              { transform: "translateY(0px) scale(1)" },
            ],
            { duration: 200, easing: "cubic-bezier(0.2, 0.85, 0.25, 1)" },
          );
          const glow = element.querySelector<SVGElement>(".kit-pad-glow");
          if (glow) {
            glow.animate(
              [
                { opacity: 0.95, transform: "scale(1.04)" },
                { opacity: 0, transform: "scale(1)" },
              ],
              { duration: 430, easing: "ease-out" },
            );
          }
        }
        badgeNonce.current += 1;
        setBadge({ pad, hand: hand ?? "ANY", grade: judgment ?? null, nonce: badgeNonce.current });
      },
    }),
    [],
  );

  useEffect(() => {
    const node = hiHatTopRef.current;
    if (node) node.style.transform = hiHatOpen ? "translateY(-14px)" : "translateY(0px)";
  }, [hiHatOpen]);

  const triggerPad = (pad: DrumPadId): void => {
    onTrigger(pad, 0.85);
  };

  const handlePointerDown = (pad: DrumPadId) => (event: PointerEvent<SVGGElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    triggerPad(pad);
  };

  const handleKeyDown = (pad: DrumPadId) => (event: KeyboardEvent<SVGGElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      triggerPad(pad);
    }
  };

  const padProps = (pad: DrumPadId) => ({
    ref: (node: SVGGElement | null) => {
      padRefs.current[pad] = node;
    },
    className: `kit-pad${activePad === pad ? " is-focused-pad" : ""}`,
    "data-pad": pad,
    role: "button" as const,
    tabIndex: 0,
    "aria-label": `${PAD_REGISTRY[pad].label} pad${
      keyHints[pad] ? ` — keyboard ${keyHints[pad]}` : ""
    }`,
    onPointerDown: handlePointerDown(pad),
    onKeyDown: handleKeyDown(pad),
  });

  const badgeDefinition = badge ? PAD_REGISTRY[badge.pad] : null;

  return (
    <div className="kit-shell">
      <div className="kit-stage">
        <svg
          className="kit-svg"
          viewBox="0 0 720 500"
          role="group"
          aria-label="Interactive ten-piece VeloKit drum kit"
        >
          <defs>
            <linearGradient id="vk-shell" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#4a3547" />
              <stop offset="45%" stopColor="#242033" />
              <stop offset="100%" stopColor="#0b0c13" />
            </linearGradient>
            <linearGradient id="vk-shell-warm" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#5c3e2d" />
              <stop offset="55%" stopColor="#2d1f1c" />
              <stop offset="100%" stopColor="#0d0b0c" />
            </linearGradient>
            <radialGradient id="vk-head" cx="38%" cy="32%" r="78%">
              <stop offset="0%" stopColor="#fffdf7" />
              <stop offset="55%" stopColor="#d8d1c4" />
              <stop offset="100%" stopColor="#8d877c" />
            </radialGradient>
            <radialGradient id="vk-kick-head" cx="40%" cy="34%" r="80%">
              <stop offset="0%" stopColor="#3a302a" />
              <stop offset="65%" stopColor="#19161a" />
              <stop offset="100%" stopColor="#08090e" />
            </radialGradient>
            <linearGradient id="vk-cymbal" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#fff1bf" />
              <stop offset="32%" stopColor="#d9ac58" />
              <stop offset="68%" stopColor="#9b6c2a" />
              <stop offset="100%" stopColor="#e6c37a" />
            </linearGradient>
            <linearGradient id="vk-cymbal-cool" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#eef4ff" />
              <stop offset="38%" stopColor="#adb9d2" />
              <stop offset="72%" stopColor="#65738f" />
              <stop offset="100%" stopColor="#b7c6e4" />
            </linearGradient>
            <linearGradient id="vk-hat" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#e9d39a" />
              <stop offset="48%" stopColor="#a27d3f" />
              <stop offset="100%" stopColor="#5d4520" />
            </linearGradient>
            <linearGradient id="vk-chrome" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#4f5868" />
              <stop offset="35%" stopColor="#f2f6fb" />
              <stop offset="65%" stopColor="#8c97a9" />
              <stop offset="100%" stopColor="#343c4b" />
            </linearGradient>
            <linearGradient id="vk-stand" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#161b26" />
              <stop offset="45%" stopColor="#8792a6" />
              <stop offset="100%" stopColor="#1a202c" />
            </linearGradient>
            <filter id="vk-glow-blur" x="-60%" y="-60%" width="220%" height="220%">
              <feGaussianBlur stdDeviation="13" />
            </filter>
            <filter id="vk-soft-shadow" x="-20%" y="-20%" width="140%" height="160%">
              <feDropShadow dx="0" dy="10" stdDeviation="8" floodColor="#000000" floodOpacity="0.5" />
            </filter>
          </defs>

          {/* Backdrop and hardware. */}
          <ellipse cx="360" cy="470" rx="315" ry="22" fill="rgba(0,0,0,0.45)" />
          <g fill="none" stroke="url(#vk-stand)" strokeLinecap="round" aria-hidden="true">
            <path d="M113 116 L113 430 M78 452 L113 398 L148 452 M113 398 L113 452" strokeWidth="5" />
            <path d="M588 100 L588 392 M554 416 L588 372 L622 416" strokeWidth="5" />
            <path d="M620 206 L620 438 M590 456 L620 420 L650 456" strokeWidth="4.5" />
            <path d="M135 250 L135 438 M100 456 L135 412 L170 456" strokeWidth="5" />
            <path d="M135 438 L112 448 M135 438 L158 448" strokeWidth="3" />
            <path d="M312 214 L312 314 M420 232 L420 326" strokeWidth="4" />
            <path d="M512 396 L502 456 M592 396 L602 456" strokeWidth="4" />
            <path d="M352 482 L352 470" strokeWidth="6" />
          </g>

          {/* 1. Kick — center-low */}
          <g {...padProps("kick")} filter="url(#vk-soft-shadow)">
            <ellipse className="kit-pad-glow" cx="352" cy="414" rx="124" ry="82" fill={PAD_REGISTRY.kick.glow} filter="url(#vk-glow-blur)" />
            <ellipse cx="352" cy="414" rx="116" ry="74" fill="url(#vk-shell-warm)" stroke="#0a0a0d" strokeWidth="2" />
            <ellipse cx="352" cy="408" rx="106" ry="67" fill="url(#vk-kick-head)" stroke="url(#vk-chrome)" strokeWidth="7" />
            <ellipse cx="352" cy="408" rx="94" ry="58" fill="none" stroke={PAD_REGISTRY.kick.color} strokeOpacity="0.42" strokeWidth="2" />
            <ellipse cx="322" cy="380" rx="38" ry="19" fill="rgba(255,255,255,0.055)" transform="rotate(-16 322 380)" />
            <text x="352" y="405" textAnchor="middle" className="kit-svg-heading" fill="#f6a13a">
              VELOKIT
            </text>
            <text x="352" y="424" textAnchor="middle" className="kit-svg-subhead" fill="rgba(255,255,255,0.62)">
              KICK · {keyHints.kick ?? "SPACE"}
            </text>
            <ellipse cx="432" cy="430" rx="7" ry="9" fill="#05070b" stroke="#5c6678" strokeWidth="2" />
          </g>

          {/* 2. Snare — center */}
          <g {...padProps("snare")}>
            <ellipse className="kit-pad-glow" cx="298" cy="286" rx="82" ry="52" fill={PAD_REGISTRY.snare.glow} filter="url(#vk-glow-blur)" />
            <rect x="234" y="284" width="128" height="48" rx="12" fill="url(#vk-shell)" stroke="#080a10" strokeWidth="2" />
            <ellipse cx="298" cy="330" rx="62" ry="18" fill="#0b0e15" />
            <ellipse cx="298" cy="284" rx="68" ry="30" fill="url(#vk-head)" stroke="url(#vk-chrome)" strokeWidth="6" />
            <ellipse cx="298" cy="284" rx="58" ry="23" fill={PAD_REGISTRY.snare.color} fillOpacity="0.12" />
            <path d="M244 296 L258 325 M276 308 L282 339 M320 309 L314 340 M352 294 L338 325" stroke="#c7d0df" strokeWidth="1.5" strokeOpacity="0.55" fill="none" />
            <ellipse cx="280" cy="275" rx="31" ry="11" fill="rgba(255,255,255,0.28)" transform="rotate(-8 280 275)" />
            <text x="298" y="287" textAnchor="middle" className="kit-svg-drum-label" fill="#101827">
              SNARE
            </text>
          </g>

          {/* 3. Closed hi-hat — bottom cymbal + pedal zone */}
          <g {...padProps("hihat_closed")}>
            <ellipse className="kit-pad-glow" cx="135" cy="252" rx="84" ry="40" fill={PAD_REGISTRY.hihat_closed.glow} filter="url(#vk-glow-blur)" />
            <rect x="64" y="245" width="142" height="42" rx="16" fill="transparent" />
            <rect x="116" y="324" width="38" height="76" rx="9" fill="url(#vk-stand)" stroke="#0b0e14" strokeWidth="1.5" />
            <ellipse cx="135" cy="414" rx="38" ry="13" fill="url(#vk-shell)" stroke="#6e798c" strokeWidth="2" />
            <ellipse cx="135" cy="247" rx="70" ry="17" fill="url(#vk-hat)" stroke="#4b3414" strokeWidth="1.6" />
            <ellipse cx="135" cy="245" rx="52" ry="11" fill="none" stroke="rgba(255,238,190,0.35)" strokeWidth="1" />
            <ellipse cx="135" cy="247" rx="16" ry="5.5" fill="#c99b45" stroke="#5a3d15" strokeWidth="1" />
            <text x="164" y="278" textAnchor="middle" className="kit-svg-micro" fill="#8af2c9">
              CLOSED
            </text>
          </g>

          {/* 4. Open hi-hat — top cymbal, lifts when open */}
          <g {...padProps("hihat_open")}>
            <ellipse className="kit-pad-glow" cx="135" cy="226" rx="82" ry="38" fill={PAD_REGISTRY.hihat_open.glow} filter="url(#vk-glow-blur)" />
            <ellipse cx="135" cy="226" rx="76" ry="28" fill="rgba(0,0,0,0.01)" />
            <g ref={hiHatTopRef} className="kit-hat-top">
              <g transform="rotate(-4 135 232)">
                <ellipse cx="135" cy="232" rx="68" ry="15" fill="url(#vk-hat)" stroke="#513914" strokeWidth="1.6" />
                <ellipse cx="135" cy="230" rx="50" ry="9" fill="none" stroke="rgba(255,238,190,0.32)" strokeWidth="1" />
                <ellipse cx="135" cy="232" rx="16" ry="5.5" fill="#d6a94e" stroke="#5a3d15" strokeWidth="1" />
                <path d="M135 215 L135 203" stroke="url(#vk-chrome)" strokeWidth="5" strokeLinecap="round" />
                <circle cx="135" cy="201" r="5" fill="url(#vk-chrome)" stroke="#2c3442" strokeWidth="1" />
                <text x="102" y="246" textAnchor="middle" className="kit-svg-micro" fill="#8af2c9">
                  {hiHatOpen ? "OPEN" : "TOP"}
                </text>
              </g>
            </g>
          </g>

          {/* 5. High tom */}
          <g {...padProps("tom_high")}>
            <ellipse className="kit-pad-glow" cx="318" cy="160" rx="72" ry="58" fill={PAD_REGISTRY.tom_high.glow} filter="url(#vk-glow-blur)" />
            <g transform="rotate(-5 318 144)">
              <rect x="262" y="144" width="112" height="68" rx="15" fill="url(#vk-shell)" stroke="#080a10" strokeWidth="2" />
              <ellipse cx="318" cy="206" rx="55" ry="18" fill="#0a0d14" />
              <ellipse cx="318" cy="144" rx="58" ry="26" fill="url(#vk-head)" stroke="url(#vk-chrome)" strokeWidth="5.5" />
              <ellipse cx="318" cy="144" rx="49" ry="20" fill={PAD_REGISTRY.tom_high.color} fillOpacity="0.12" />
              <text x="318" y="148" textAnchor="middle" className="kit-svg-drum-label" fill="#101827">
                TOM 1
              </text>
              <rect x="286" y="170" width="12" height="5" rx="2.5" fill="#aeb9ca" />
              <rect x="338" y="170" width="12" height="5" rx="2.5" fill="#aeb9ca" />
            </g>
          </g>

          {/* 6. Mid tom */}
          <g {...padProps("tom_mid")}>
            <ellipse className="kit-pad-glow" cx="420" cy="182" rx="78" ry="64" fill={PAD_REGISTRY.tom_mid.glow} filter="url(#vk-glow-blur)" />
            <g transform="rotate(3 420 168)">
              <rect x="360" y="168" width="120" height="78" rx="17" fill="url(#vk-shell-warm)" stroke="#080a10" strokeWidth="2" />
              <ellipse cx="420" cy="241" rx="59" ry="20" fill="#0a0d14" />
              <ellipse cx="420" cy="168" rx="62" ry="28" fill="url(#vk-head)" stroke="url(#vk-chrome)" strokeWidth="5.5" />
              <ellipse cx="420" cy="168" rx="52" ry="22" fill={PAD_REGISTRY.tom_mid.color} fillOpacity="0.12" />
              <text x="420" y="172" textAnchor="middle" className="kit-svg-drum-label" fill="#101827">
                TOM 2
              </text>
              <rect x="386" y="196" width="12" height="5" rx="2.5" fill="#aeb9ca" />
              <rect x="442" y="196" width="12" height="5" rx="2.5" fill="#aeb9ca" />
            </g>
          </g>

          {/* 7. Floor tom */}
          <g {...padProps("tom_floor")}>
            <ellipse className="kit-pad-glow" cx="552" cy="336" rx="84" ry="88" fill={PAD_REGISTRY.tom_floor.glow} filter="url(#vk-glow-blur)" />
            <rect x="486" y="318" width="132" height="106" rx="20" fill="url(#vk-shell-warm)" stroke="#080a10" strokeWidth="2" />
            <ellipse cx="552" cy="420" rx="65" ry="21" fill="#090c12" />
            <rect x="491" y="350" width="10" height="20" rx="4" fill="#b8c2d2" />
            <rect x="603" y="350" width="10" height="20" rx="4" fill="#b8c2d2" />
            <ellipse cx="552" cy="318" rx="66" ry="30" fill="url(#vk-head)" stroke="url(#vk-chrome)" strokeWidth="6" />
            <ellipse cx="552" cy="318" rx="56" ry="23" fill={PAD_REGISTRY.tom_floor.color} fillOpacity="0.13" />
            <text x="552" y="322" textAnchor="middle" className="kit-svg-drum-label" fill="#101827">
              FLOOR
            </text>
          </g>

          {/* 8. Left crash */}
          <g {...padProps("crash_left")}>
            <ellipse className="kit-pad-glow" cx="113" cy="104" rx="102" ry="50" fill={PAD_REGISTRY.crash_left.glow} filter="url(#vk-glow-blur)" />
            <g transform="rotate(-10 113 104)">
              <ellipse cx="113" cy="104" rx="88" ry="29" fill="url(#vk-cymbal)" stroke="#5d4218" strokeWidth="1.8" />
              <ellipse cx="113" cy="103" rx="70" ry="21" fill="none" stroke="rgba(255,244,206,0.3)" strokeWidth="1" />
              <ellipse cx="113" cy="104" rx="48" ry="14" fill="none" stroke="rgba(74,48,12,0.32)" strokeWidth="1" />
              <ellipse cx="113" cy="102" rx="21" ry="8" fill="#f4d58e" stroke="#6f4d1b" strokeWidth="1.3" />
              <path d="M45 96 C78 82 142 82 181 98" fill="none" stroke="rgba(255,255,255,0.5)" strokeWidth="2" strokeLinecap="round" />
              <text x="113" y="137" textAnchor="middle" className="kit-svg-micro" fill="#ffd166">
                CRASH L
              </text>
            </g>
          </g>

          {/* 9. Right crash */}
          <g {...padProps("crash_right")}>
            <ellipse className="kit-pad-glow" cx="588" cy="94" rx="94" ry="46" fill={PAD_REGISTRY.crash_right.glow} filter="url(#vk-glow-blur)" />
            <g transform="rotate(10 588 94)">
              <ellipse cx="588" cy="94" rx="80" ry="27" fill="url(#vk-cymbal-cool)" stroke="#39465e" strokeWidth="1.8" />
              <ellipse cx="588" cy="93" rx="62" ry="19" fill="none" stroke="rgba(255,255,255,0.34)" strokeWidth="1" />
              <ellipse cx="588" cy="94" rx="42" ry="13" fill="none" stroke="rgba(35,48,74,0.32)" strokeWidth="1" />
              <ellipse cx="588" cy="92" rx="20" ry="7.5" fill="#f2f6ff" stroke="#4d5e7d" strokeWidth="1.3" />
              <path d="M526 86 C556 75 618 75 650 88" fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="2" strokeLinecap="round" />
              <text x="588" y="127" textAnchor="middle" className="kit-svg-micro" fill="#b59cff">
                CRASH R
              </text>
            </g>
          </g>

          {/* 10. Ride */}
          <g {...padProps("ride")}>
            <ellipse className="kit-pad-glow" cx="612" cy="198" rx="88" ry="50" fill={PAD_REGISTRY.ride.glow} filter="url(#vk-glow-blur)" />
            <g transform="rotate(7 612 198)">
              <ellipse cx="612" cy="198" rx="76" ry="27" fill="url(#vk-cymbal-cool)" stroke="#37465f" strokeWidth="1.8" />
              <ellipse cx="612" cy="197" rx="59" ry="20" fill="none" stroke="rgba(255,255,255,0.36)" strokeWidth="1.2" />
              <ellipse cx="612" cy="198" rx="37" ry="13" fill="none" stroke="rgba(26,40,66,0.38)" strokeWidth="1" />
              <ellipse cx="612" cy="196" rx="18" ry="7" fill="#eff5ff" stroke="#3c4d6c" strokeWidth="1.3" />
              <path d="M554 190 C580 178 642 178 669 192" fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="2" strokeLinecap="round" />
              <text x="612" y="232" textAnchor="middle" className="kit-svg-micro" fill="#6fb7ff">
                RIDE
              </text>
            </g>
          </g>
        </svg>
      </div>

      <div className="kit-badge" aria-hidden="true">
        {badge && badgeDefinition ? (
          <>
            <span
              key={badge.nonce}
              className="kit-badge-stick"
              style={{ borderColor: badgeDefinition.color, color: badgeDefinition.color }}
            >
              {badge.hand === "ANY" ? "●" : badge.hand}
            </span>
            <span className="kit-badge-copy">
              <strong>{badgeDefinition.label}</strong>
              <small>{badge.grade ? GRADE_LABEL[badge.grade] : "STICKING"}</small>
            </span>
          </>
        ) : (
          <>
            <span className="kit-badge-stick kit-badge-stick-idle">L</span>
            <span className="kit-badge-copy">
              <strong>Click, tap or play a key</strong>
              <small>Sticking badge appears here</small>
            </span>
          </>
        )}
      </div>
    </div>
  );
});
