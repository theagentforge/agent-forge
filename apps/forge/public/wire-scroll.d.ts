// Types for the Wire's scrolling (public/wire-scroll.js, ADR 0156 am. 8), imported by the tests.
export declare const SETTLE_MS: number;
export declare function routeWheel(now: number, overSince: number, pageScrolledAt: number, scrollable: boolean): "page" | "box";
export declare function wheelPixels(delta: number, mode: number, pageHeight: number): number;
export declare function boot(doc: Document, win: Window): { route: () => "page" | "box" } | null;
