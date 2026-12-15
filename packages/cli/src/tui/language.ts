import { createContext, useContext } from "react";

export type Language = "zh" | "en";
export const LanguageContext = createContext<Language>("zh");
export function useLanguage(): Language {
  return useContext(LanguageContext);
}

export function consoleLanguage(value = process.env.CR_LANG): Language {
  return /^en(?:[-_.]|$)/i.test(value?.trim() ?? "") ? "en" : "zh";
}
