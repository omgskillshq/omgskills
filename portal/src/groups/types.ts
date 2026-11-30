export type GroupVisibility = "public" | "restricted" | "private";

export type SkillGroup = {
  id: string;
  name: string;
  description: string | null;
  slug: string;
  visibility?: GroupVisibility;
  isFavorites?: boolean;
  disabledAt?: string | null;
  itemCount: number;
  /** Owner's Set list only: own saved skills with a newer saved version than the Set has. */
  updateCount?: number;
  /** Owner only: "review", "auto" or "frozen". */
  updatePolicy?: string;
  allowedEmailCount?: number;
  allowedEmails?: { id: string; email: string }[];
  ownerDisplayName?: string;
  appDeepLink?: string | null;
  syncedSkillIds?: string[];
};

export type SkillGroupItem = {
  id: string;
  syncedSkillId?: string | null;
  catalogSkillId?: string | null;
  kind: string;
  name: string;
  description: string;
  githubUrl: string | null;
  source: string;
  position: number;
  cloudShared?: boolean;
  /** Owner only: the saved skill (cloud save key) a cloud-shared item comes from. */
  cloudKey?: string;
  /** Private items: the version invitees install; its instructions can be read on the web. */
  sharedReleaseId?: string;
  updateAvailable?: boolean;
  /** Private items: the background scan of the version people install; null before it's scanned. */
  scan?: unknown;
  /** People can't install it, and why (public viewers only learn that they can't). */
  viewOnly?: unknown;
  /** Owner only: its skill has synced since it was added, so the owner can share that version. */
  syncedCopyReady?: boolean;
  /** Owner only: added from the owner's own Mac, so a synced version can be shared from the Set. */
  fixableHere?: boolean;
};

export type SkillGroupDetail = SkillGroup & {
  accessRole: "owner" | "invited" | "public";
};

export type GroupProfile = {
  handle: string | null;
};
