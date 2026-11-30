import type { PortalApi } from "@/portal-api";
import type {
  GroupVisibility,
  SkillGroup,
  SkillGroupDetail,
  SkillGroupItem,
} from "@/groups/types";

export async function listOwnedGroups(api: PortalApi): Promise<SkillGroup[]> {
  const result = await api<{ groups: SkillGroup[] }>("/api/portal/groups");
  return result.groups;
}

export async function listSharedGroups(api: PortalApi): Promise<SkillGroup[]> {
  const result = await api<{ groups: SkillGroup[] }>("/api/portal/shared");
  return result.groups;
}

export async function createGroup(
  api: PortalApi,
  name: string,
  visibility: GroupVisibility = "private",
  syncedSkillIds: string[] = []
) {
  return api<{ groupId: string }>("/api/portal/groups", {
    method: "POST",
    body: JSON.stringify({ name, visibility, syncedSkillIds }),
  });
}

export async function createFavoritesGroup(
  api: PortalApi,
  syncedSkillId: string
) {
  return api("/api/portal/groups", {
    method: "POST",
    body: JSON.stringify({
      name: "Favorite Skills",
      visibility: "public",
      isFavorites: true,
      syncedSkillIds: [syncedSkillId],
    }),
  });
}

export async function createCatalogFavoritesGroup(api: PortalApi, catalogSkillId: string) {
  return api<{ groupId: string }>("/api/portal/groups", {
    method: "POST",
    body: JSON.stringify({ name: "Favorite Skills", visibility: "public", isFavorites: true, catalogSkillId }),
  });
}

export async function updateGroupVisibility(
  api: PortalApi,
  groupId: string,
  visibility: GroupVisibility
) {
  return api(`/api/portal/groups/${groupId}`, {
    method: "PATCH",
    body: JSON.stringify({ visibility }),
  });
}

export async function updateGroup(
  api: PortalApi,
  groupId: string,
  changes: { name?: string; description?: string; visibility?: GroupVisibility; updatePolicy?: "review" | "auto" | "frozen" }
) {
  return api(`/api/portal/groups/${groupId}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

export async function deleteGroup(api: PortalApi, groupId: string) {
  return api(`/api/portal/groups/${groupId}`, { method: "DELETE" });
}

export async function updateGroupModeration(
  api: PortalApi,
  groupId: string,
  disabled: boolean
) {
  return api(`/api/portal/groups/${groupId}/moderation`, {
    method: "PATCH",
    body: JSON.stringify({ disabled }),
  });
}

export async function loadGroupDetail(api: PortalApi, groupId: string) {
  const result = await api<{
    group: SkillGroup;
    items: SkillGroupItem[];
    accessRole: SkillGroupDetail["accessRole"];
    canContribute?: boolean;
  }>(`/api/portal/groups/${groupId}`);
  return {
    group: { ...result.group, accessRole: result.accessRole, ...(result.canContribute === true ? { canContribute: true } : {}) },
    items: result.items,
  };
}

export async function addGroupAllowedEmail(api: PortalApi, groupId: string, email: string) {
  return api(`/api/portal/groups/${groupId}/allowed-emails`, {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

/** Lets an invited person add skills to the Set, or stops them. */
export async function setGroupContributor(api: PortalApi, groupId: string, emailId: string, canContribute: boolean) {
  return api(`/api/portal/groups/${groupId}/allowed-emails`, {
    method: "PATCH",
    body: JSON.stringify({ emailId, canContribute }),
  });
}

export async function removeGroupAllowedEmail(api: PortalApi, groupId: string, emailId: string) {
  return api(`/api/portal/groups/${groupId}/allowed-emails`, {
    method: "DELETE",
    body: JSON.stringify({ emailId }),
  });
}

/** A skill in My skills that no Mac has now: the Set gets its saved copy. */
export async function addSavedSkillToGroup(api: PortalApi, groupId: string, cloudKey: string) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "POST",
    body: JSON.stringify({ kind: "synced", cloudKey }),
  });
}

export async function addSyncedSkillToGroup(
  api: PortalApi,
  groupId: string,
  syncedSkillId: string
) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "POST",
    body: JSON.stringify({ kind: "synced", syncedSkillId }),
  });
}

export async function removeGroupItem(api: PortalApi, groupId: string, itemId: string) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "DELETE",
    body: JSON.stringify({ itemId }),
  });
}

/** Moves a skill shared from cloud save to the owner's newest saved version. */
/** `releaseId`: the version the owner reviewed; the server refuses when a newer one was saved since. */
export async function updateGroupItem(api: PortalApi, groupId: string, itemId: string, releaseId?: string) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "PATCH",
    body: JSON.stringify(releaseId ? { updateItemId: itemId, releaseId } : { updateItemId: itemId }),
  });
}

/** Puts the owner's synced version of a skill people couldn't install into the Set. */
export async function shareSyncedGroupItem(api: PortalApi, groupId: string, itemId: string) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "PATCH",
    body: JSON.stringify({ shareSyncedItemId: itemId }),
  });
}

/** The owner's look at a newer saved version of one of their skills in a Set: what changed and its scan. */
export async function readGroupItemUpdate(api: PortalApi, groupId: string, itemId: string) {
  return api(`/api/portal/groups/${groupId}/items?update=${encodeURIComponent(itemId)}`);
}

/** The Set's history for its owner: who updated which skill, and changes to its updates setting. */
export async function readGroupHistory(api: PortalApi, groupId: string) {
  return api(`/api/portal/groups/${groupId}/items?history=1`);
}

export async function reorderGroupItems(api: PortalApi, groupId: string, itemIds: string[]) {
  return api(`/api/portal/groups/${groupId}/items`, {
    method: "PATCH",
    body: JSON.stringify({ itemIds }),
  });
}
