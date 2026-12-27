/** Runtime shim so compiled dist/*.js can resolve ../shared/untrusted.mjs (source/tsc resolve ../../shared via ../shared). */
export * from "../../shared/untrusted.mjs";
