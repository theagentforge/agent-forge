// Types for the home headline's rotation (public/hero-rotate.js, ADR 0156 am. 6 and 8), imported by the tests.
export interface HeroVarState {
  n: number;
  current: number;
  reduce: boolean;
  playing: boolean;
  focus: boolean;
  hidden: boolean;
}
export type HeroVarEvent = { type: "tick" } | { type: "next" } | { type: "toggle" } | { type: "focus" | "hidden"; on: boolean };
export declare const HERO_ROTATE_MS: number;
export declare const FADE_MS: number;
export declare function initial(n: number, current: number, reduce: boolean): HeroVarState;
export declare function running(s: HeroVarState): boolean;
export declare function update(s: HeroVarState, ev: HeroVarEvent): HeroVarState;
export declare function announces(ev: HeroVarEvent): boolean;
export declare const PAUSE_LABEL: "Pause headlines";
export declare const NEXT_BEACON: string;
export declare function buttonState(s: HeroVarState): { label: "Pause headlines"; pressed: boolean };
export declare function holdsOnFocus(target: unknown, pause: unknown): boolean;
export declare function boot(doc: Document, win: Window): { state: () => HeroVarState } | null;
