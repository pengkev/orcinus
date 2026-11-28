declare const ORCA_BUILD_ID: string | undefined;
export const BUILD_ID = typeof ORCA_BUILD_ID === "undefined" ? "development" : ORCA_BUILD_ID;
