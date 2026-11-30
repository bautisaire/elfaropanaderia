import { useEffect, useRef, useState } from "react";
import type { ReactElement, RefObject } from "react";

// Vista alternativa del sorteo: una lista numerada montada sobre un tambor 3D
// (tipo rodillo de tragamonedas). NO elige nada: lee en cada frame el ángulo
// real de la ruleta (que sigue girando oculta) y muestra la porción que está
// bajo el puntero. Así el resultado es exactamente el mismo que el de la ruleta.

export interface DrumParticipant {
  id: string;
  name?: string;
  phoneOrEmail?: string;
}

export interface DrumSlice {
  participant: DrumParticipant;
  startAngle: number;
  endAngle: number;
  sliceAngle: number;
}

interface Props {
  wheelRef: RefObject<HTMLDivElement | null>;
  slices: DrumSlice[];
  colors: string[];
  getNumber: (participant: DrumParticipant) => number;
  /** Cuando la ruleta está quieta, centra la fila exacta con un pequeño rebote. */
  snap: boolean;
  /** Resalta la fila central como ganadora. */
  highlight: boolean;
}

const ROW_H = 72; // px
const STEP = 18; // grados entre filas sobre el cilindro
const RADIUS = ROW_H / 2 / Math.tan(((STEP / 2) * Math.PI) / 180);
const HALF_WINDOW = 6; // filas renderizadas a cada lado del centro

function readWheelAngle(el: HTMLElement): number {
  const tr = window.getComputedStyle(el).transform;
  if (!tr || tr === "none") return 0;
  const m = tr.match(/matrix(?:3d)?\(([^)]+)\)/);
  if (!m) return 0;
  const [a, b] = m[1].split(",").map(Number);
  let deg = (Math.atan2(b, a) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

// Posición continua en la lista: entero = puntero en el centro de esa porción.
function positionFromAngle(wheelDeg: number, slices: DrumSlice[]): number {
  const pointer = (360 - wheelDeg) % 360;
  let i = slices.findIndex((s) => pointer >= s.startAngle && pointer < s.endAngle);
  if (i === -1) i = slices.length - 1; // redondeo cerca de 360°
  const s = slices[i];
  const frac = s.sliceAngle > 0 ? (pointer - s.startAngle) / s.sliceAngle : 0.5;
  return i + frac - 0.5;
}

export default function RuletaDrum({ wheelRef, slices, colors, getNumber, snap, highlight }: Props) {
  const [pos, setPos] = useState(0);
  const slicesRef = useRef(slices);
  slicesRef.current = slices;

  useEffect(() => {
    let frame: number;
    let last = Number.NaN;
    const loop = () => {
      const el = wheelRef.current;
      const list = slicesRef.current;
      if (el && list.length > 0) {
        const next = positionFromAngle(readWheelAngle(el), list);
        if (!(Math.abs(next - last) < 0.0005)) {
          last = next;
          setPos(next);
        }
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [wheelRef]);

  const n = slices.length;
  if (n === 0) return null;

  const shown = snap ? Math.round(pos) : pos;
  const base = Math.floor(shown);
  const f = shown - base;
  const centerAbs = Math.round(pos);

  const rows: ReactElement[] = [];
  for (let k = -HALF_WINDOW; k <= HALF_WINDOW; k++) {
    const angle = (k - f) * STEP;
    if (Math.abs(angle) > 96) continue;
    const abs = base + k;
    const idx = ((abs % n) + n) % n;
    const p = slices[idx].participant;
    const name = p.name || p.phoneOrEmail || "Participante";
    const cos = Math.cos((angle * Math.PI) / 180);
    const isWinner = highlight && abs === centerAbs;

    rows.push(
      <div
        key={abs}
        className={`ruleta-drum-row${isWinner ? " is-winner" : ""}`}
        style={{
          height: ROW_H,
          marginTop: -ROW_H / 2,
          transform: `rotateX(${-angle}deg) translateZ(${RADIUS}px)`,
          opacity: Math.max(0, cos) ** 1.4,
          transition: snap
            ? "transform 0.5s cubic-bezier(0.3, 1.6, 0.5, 1), opacity 0.5s ease"
            : "none",
        }}
      >
        <span className="ruleta-drum-dot" style={{ background: colors[idx % colors.length] }} />
        <span className="ruleta-drum-num">{getNumber(p)}.</span>
        <span className="ruleta-drum-name">{name}</span>
      </div>
    );
  }

  return (
    <div className="ruleta-drum" style={{ height: RADIUS * 2 + 20 }}>
      <div className="ruleta-drum-band" style={{ height: ROW_H }} />
      <div className="ruleta-drum-arrow left" />
      <div className="ruleta-drum-arrow right" />
      <div className="ruleta-drum-cylinder">{rows}</div>
      <div className="ruleta-drum-fade" />
    </div>
  );
}
