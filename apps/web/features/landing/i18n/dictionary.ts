import { createEnDict } from "./en";
import { createZhDict } from "./zh";
import {
  toLandingDictionaryLocale,
  type LandingDict,
  type LandingDictionaryLocale,
  type Locale,
} from "./types";

const dictionaryFactories: Record<
  LandingDictionaryLocale,
  () => LandingDict
> = {
  en: createEnDict,
  zh: createZhDict,
};

export function createLandingDict(locale: Locale): LandingDict {
  return dictionaryFactories[toLandingDictionaryLocale(locale)]();
}
