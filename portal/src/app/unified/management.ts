import type { ReactNode } from "react";
import type { PortalSet, LoadState, UpdatePolicy, Visibility } from "../model";
import type { SkillDisplay } from "./model";

export type UnifiedManagement = {
  busy: boolean;
  blocked: boolean;
  notice: string;
  /** A short confirmation after a skill is added to or removed from a set; `id` changes each time. */
  toast?: { text: string; id: number } | null;
  create: (skills?: SkillDisplay[]) => void;
  /** `choices`: what the Set's skill picker offers (all of My skills, saved ones too); defaults to installed skills. */
  add: (skills: SkillDisplay[], set?: PortalSet, choices?: SkillDisplay[]) => void;
  favorite: (skill: SkillDisplay) => void;
  rename: (set: PortalSet) => void;
  access: (set: PortalSet) => void;
  visibility: (set: PortalSet, visibility: Visibility) => void;
  /** Sets how the Set takes its skills' newer versions. */
  updatePolicy?: (set: PortalSet, policy: UpdatePolicy) => void;
  /** Asks, then takes one or more skills out of a Set (not off the Mac). */
  remove: (set: PortalSet, skills: SkillDisplay[]) => void;
  reorder: (set: PortalSet, itemId: string, offset: -1 | 1) => void;
  /** Moves a skill shared from cloud save to the owner's newest saved version. */
  updateItem?: (set: PortalSet, itemId: string) => void;
  /** Puts the synced version of a skill people couldn't install into the Set. */
  shareSynced?: (set: PortalSet, itemId: string) => void;
  /** Opens the owner's review of newer saved versions of their skills in the Set. */
  reviewUpdates?: (set: PortalSet) => void;
  /** Opens the Set's history for the owner: who updated which skill, and updates-setting changes. */
  history?: (set: PortalSet) => void;
  moderate: (set: PortalSet) => void;
  /** Asks, then deletes a Set for good, for its owner and everyone it's shared with. Skills stay where they are. */
  deleteSet?: (set: PortalSet) => void;
  copyLink: (set: PortalSet) => void;
  /** `npx omgskills add <Set page>` for any terminal (Windows, Linux or Mac), or null when the Set has no page to install from. */
  terminalCommand?: (set: PortalSet) => string | null;
  copyCommand?: (set: PortalSet) => void;
  /** The companion's Set install link, or null while Mac Set installs are off. */
  installLink?: (set: PortalSet) => string | null;
  dialog: (theme: string) => ReactNode;
  detail: { set: PortalSet | null; state: LoadState; error: string; retry: () => void;
    /** The Set shown is the last loaded one while a newer copy loads. */
    refreshing?: boolean;
    catalog?: { state: LoadState; note: string; retry: () => void } };
};
