import type { PortalSet } from "../../app/model";
import { membershipStatus } from "../../app/model";
import { scanCopyKeys } from "../../cloud-save/cloud-save";
import type { SkillDisplay } from "../../app/unified/model";

/** Splits skills for one add: installed copies, saved library skills, and saved personal skills (by saved copy). */
export function addable(skills: SkillDisplay[]) {
  const unknown = skills.find(skill => !skill.installed && !skill.catalogId && !skill.cloudKey);
  if (unknown) throw new Error(`${unknown.name} can't be added to a set. Refresh and try again.`);
  return {
    skills: skills.flatMap(skill => skill.installed ? [skill.installed] : []),
    catalogIds: skills.flatMap(skill => !skill.installed && skill.catalogId ? [skill.catalogId] : []),
    saved: skills.flatMap(skill => !skill.installed && !skill.catalogId && skill.cloudKey ? [{ key: skill.cloudKey, name: skill.name }] : []),
  };
}

/** Whether a skill is in a Set: true, false, or null when the Set can't tell. */
export function setStatus(set: PortalSet, skill: SkillDisplay): boolean | null {
  if (skill.installed) return membershipStatus(set, skill.installed);
  // Set lists carry no items, only a count: saved skills can't be checked until the Set is opened.
  if (!set.items.length && (set.itemCount ?? 0) > 0) return null;
  if (skill.catalogId) return set.items.some(item => item.catalogSkillId === skill.catalogId);
  if (skill.cloudKey) return set.items.some(item => item.cloudKey === skill.cloudKey);
  return null;
}

/**
 * A contributor's add: their saved skills (by saved copy) and library skills. An installed skill goes in by its saved
 * copy, or as the library skill it is; one that's neither can't be added to someone else's Set.
 */
export function contributorAddable(skills: SkillDisplay[]) {
  const unsaved = skills.find(skill => !skill.catalogId && !savedKey(skill));
  if (unsaved) throw new Error(`${unsaved.name} isn't saved to My skills, so it can't be added to someone else's set.`);
  return {
    skills: [],
    catalogIds: skills.flatMap(skill => skill.catalogId ? [skill.catalogId] : []),
    saved: skills.flatMap(skill => !skill.catalogId ? [{ key: savedKey(skill)!, name: skill.name }] : []),
  };
}

/** The key a skill is saved to My skills under: its saved copy's, or the one its installed copy saves under. */
export function savedKey(skill: SkillDisplay): string | undefined {
  return skill.cloudKey ?? (skill.installed ? scanCopyKeys(skill.installed.sourceSkills)[0] : undefined);
}
