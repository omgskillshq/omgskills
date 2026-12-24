import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Dialog, DropdownMenu } from "radix-ui";
import { AppLink } from "./AppLink";
import type { LeaderboardSkill } from "./leaderboards";
import {
  createLucideIcon,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  EyeOff,
  ArrowUpRight,
  Atom,
  ChartNoAxesColumn,
  CodeXml,
  BookOpen,
  Bot,
  Braces,
  Bug,
  Building2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CirclePlay,
  Compass,
  Copy,
  Trash2,
  Download,
  FileText,
  FileSearch,
  Folder,
  GitBranch,
  Globe,
  Heart,
  Laptop,
  Maximize2,
  Minimize2,
  ListPlus,
  ListChecks,
  Lock,
  LogOut,
  Monitor,
  Menu as MenuIcon,
  Moon,
  MoreHorizontal,
  Newspaper,
  Palette,
  PanelLeft,
  Pencil,
  Plus,
  Presentation,
  RefreshCw,
  Snowflake,
  History,
  LoaderCircle,
  Search,
  SearchCheck,
  SearchX,
  Server,
  Cloud,
  Shapes,
  Share,
  SquareTerminal,
  ShieldAlert,
  ShieldCheck,
  ShieldUser,
  Smartphone,
  PanelsTopLeft,
  Star,
  Sun,
  Target,
  Table,
  TrendingUp,
  User,
  UserCheck,
  Users,
  X,
  type LucideIcon,
  Settings,
} from "lucide-react";
import {
  isMember,
  macAppSeen,
  macInstallsBoth,
  macAddsAgent,
  macTakesRemoveChoice,
  visibilityLabels,
  updatePolicies,
  updatePolicyLabels,
  updatePolicyDescriptions,
  type PortalData,
  type PortalSet,
  type Visibility,
  type LoadState,
} from "../model";
import {
  isDiscovery,
  openSkillNavigation,
  isFavorite,
  matchesSearch,
  skillDisplays,
  liveSkill,
  installSavedLink,
  addAgentLink,
  matchVersionsLink,
  maxRemoveFromMac,
  removeFromMacLink,
  liveMine,
  setSkillDisplays,
  setAccessSummary,
  starCount,
  agentKind,
  catalogSkillPath,
  discoverCollectionPage,
  inventorySummary,
  cloudSharedLabel,
  viewOnlyText,
  skillsByOrigin,
  skillsByCreator,
  notInstalledSkills,
  addedSkills,
  byInstalled,
  byName,
  type SkillShow,
  type CatalogDisplay,
  type Navigation,
  type SkillDisplay,
  type View,
} from "./model";
import "./unified.css";
import type { PublicStatus } from "./use-public-catalog";
import type { UnifiedManagement } from "./management";
import { publicPageRequest, publicSorts, type PublicSort } from "./public-paging";
import { displaySourceName, displaySourceNames, installedSetNames, skillVersions } from "../../synced-skill-grouping";
import { CreatorSocialLinks, CreatorProfileDetails } from "./CreatorProfileDetails";
import { discoveryCreatorGroups, featuredProfiles, isCompany } from "./discovery-presentation";
import { descriptionParagraphs, descriptionSummary, whenLead } from "./description-paragraphs";
import { Avatar } from "./Avatar";
import { DataPage } from "./DataPage";
import { DevelopersPage } from "./DevelopersPage";
import { MY_SKILLS_MCP_URL } from "./McpPanel";
import { isMacDevice } from "./install-command";
import { SiteFooter } from "./SiteFooter";
import { SourceTrending, sourceTrendingUpdated } from "./SourceTrending";
import type { SourceTrendingEntry } from "../../../../scripts/source-trending-format.mjs";
import { saveTheme, storedTheme, type Theme } from "./theme-preference";
import { trackEvent } from "./analytics";
import { SavedSkillReadme, SavedVersionsList, SharedSkillReadme, SkillReadme, savedSkillKeys } from "./SkillReadme";
import type { SavedSkillMdLoader, SavedVersionsLoader, SharedSkillMdLoader } from "../../cloud-save/cloud-save";
import { PullToRefresh } from "./PullToRefresh";
import { AlphaRail, railLetter, railLettersOf as railLetters } from "./AlphaRail";
import { SkillSyncSection, type CloudInfo } from "./CloudStatus";
import { SetItemScan } from "./SetItemScan";
import { LibraryMatchPicker, libraryMatchOf, potentialMatch } from "./LibraryMatchPicker";
import { fitTip, useTipFit } from "./tip-bounds";
import type { CatalogSummary } from "./model";
import { ReviewBadge } from "./ReviewBadge";
import { looksLikeGithubLink, type MySkillAdditions } from "../my-skills-additions";
import { AddSkillForm } from "./AddSkillDialog";
import { PortalApiError } from "../../api-error";
import { cleanScan, cloudSkillRows, installationCloudKey, safetyGroups, safetyStatus, scanCopyKeys, type CloudScanFinding, type SafetyStatus, needsAttention, localOnlyReason, setsNote, skillCloudRow, statusText } from "../../cloud-save/cloud-save";
import { agentReviewPrompt, findingInfo, findingPlace, installerView, skillFolder, type FlaggedSkill } from "../../cloud-save/scan-findings";

// Official Lucide artwork (ISC): https://lucide.dev/icons/package-question-mark (not in our installed version yet).
const PackageQuestionMark = createLucideIcon("PackageQuestionMark", [
  ["path", { d: "M12 22V12l8.71-5", key: "a" }],
  ["path", { d: "M21 10.342V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2.33-1.332", key: "b" }],
  ["path", { d: "M3.29 7 12 12", key: "c" }],
  ["path", { d: "m7.5 4.27 9 5.15", key: "d" }],
  ["path", { d: "M19 18.5c.5-1 2-1 2-2.5a2 2 0 00-2-2 2.5 2.5 0 00-2 1", key: "e" }],
  ["path", { d: "M19 22h.01", key: "f" }],
]);

// Official Lucide artwork (ISC): https://lucide.dev/icons/playing-cards-fan
// This icon is not yet included in our installed Lucide version.
const PlayingCardsFan = createLucideIcon("PlayingCardsFan", [
  ["path", { d: "M12.65 7.65a2 2 0 012.629-1.046l5.51 2.374a2 2 0 011.046 2.628l-3.957 9.184a2 2 0 01-2.628 1.046l-5.51-2.374a2 2 0 01-1.046-2.628z", key: "front" }],
  ["path", { d: "M18 7.777V4a2 2 0 00-2-2h-6a2 2 0 00-2 2v10a2 2 0 001.137 1.805", key: "middle" }],
  ["path", { d: "m8 4.389-4.364.809a2 2 0 00-1.602 2.33l1.822 9.833a2 2 0 002.331 1.602l2.542-.47", key: "back" }],
]);

type Props = {
  data: PortalData;
  catalog: CatalogDisplay;
  nav: Navigation;
  navigate: (next: Navigation, replace?: boolean) => void;
  /** The address a public place links to (its own site page when it has one), or null to keep a
   * button. Hosts without real addresses leave it out. */
  linkHref?: (next: Navigation) => string | null;
  signedIn: boolean;
  onSession: (signedIn: boolean) => void;
  onFavorite: (skill: SkillDisplay) => void;
  onCreateSet: (name: string, skills: SkillDisplay[]) => void;
  onMembership: (setId: string, skills: SkillDisplay[], add: boolean) => void;
  onVisibility: (setId: string, visibility: Visibility) => void;
  state: LoadState;
  retry: () => void;
  /** Reloads the signed-in data in place, for pull to refresh. */
  refresh?: () => Promise<unknown>;
  previewBar: ReactNode;
  publicStatus?: PublicStatus;
  readOnlyAccount?: boolean;
  onSignIn?: () => void;
  management?: UnifiedManagement;
  accountPages?: (view: View, theme: string) => ReactNode;
  /** Deleting the account: the last section of Settings. */
  accountDeletion?: (theme: string) => ReactNode;
  /** Reads a local skill's instructions from the user's cloud save, when signed in. */
  savedSkillMd?: SavedSkillMdLoader;
  /** Reads a private Set item's instructions for people the Set is shared with. */
  sharedSkillMd?: SharedSkillMdLoader;
  /** Lists a local skill's saved versions, so an older one can be restored on a Mac. */
  savedVersions?: SavedVersionsLoader;
  /** Each skill's cloud save status, shown in the list and the detail panel. */
  cloud?: CloudInfo;
  /** Library skills added to My skills; absent where the account can't keep them. */
  additions?: MySkillAdditions;
  /** Saves which library skill a personal skill is, when several share its content (null: it's the person's own). */
  /** nameKey: when keeping another library skill with the copy's name (see LibraryMatchPicker). */
  chooseLibraryMatch?: (matchKey: string, catalogSkillId: string | null, nameKey?: string, noneOf?: boolean) => Promise<void>;
  /** Library details for those choices. */
  libraryMatchDetails?: (ids: string[], signal: AbortSignal) => Promise<(CatalogSummary | null)[]>;
  /** My skills is still waiting on its cloud and added skills, so its count would jump. */
  mySkillsLoading?: boolean;
  /** appKnown: the account has a connected Mac, so the app is most likely installed. installsBoth: every connected Mac can install in both agents. */
  publicInstallAction?: (skill: SkillDisplay, detailReady: boolean, appKnown: boolean, installsBoth: boolean) => ReactNode;
  /** Clears a saved install request when the user cancels from the Install button. */
  onInstallCancel?: () => void;
  /** Shown once on arrival, e.g. after a broken address fell back to Discover. */
  initialNotice?: string;
  supportedAccountViews?: readonly View[];
};

/** Beside a skill's name, only when its files stay on the Mac: a blue dot and why, in a few words. */
function CloudAttention({ status }: { status?: Parameters<typeof needsAttention>[0] }) {
  if (!status || !needsAttention(status)) return null;
  // The row's own label already says it (attentionLabel), so this reads once.
  return <span className="ua-row-local" data-status={status} title={statusText[status]} aria-hidden="true">
    <span className="ua-local-dot" /><span className="ua-row-local-reason">{localOnlyReason[status]}</span>
  </span>;
}

// Semi-bolds the "Use when ..." lead-in so the reader sees when to use the skill first.
function DescriptionParagraph({ text }: { text: string }) {
  const lead = whenLead(text);
  return lead ? <><strong className="ua-when-lead">{lead}</strong>{text.slice(lead.length)}</> : <>{text}</>;
}

function IconButton({
  label,
  children,
  ...props
}: ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      className="ua-icon"
      title={label}
      aria-label={label}
      {...props}
    >
      {children}
    </button>
  );
}
// A plain icon (not a button look) whose words show on hover, or on tap for touch screens.
function KindTip({ label, icon: Icon }: { label: string; icon: LucideIcon }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useTipFit(button, open, label);
  return (
    <button ref={button} type="button" className="ua-kind-tip" aria-label={label} data-open={open}
      onPointerEnter={event => fitTip(event.currentTarget)} onFocus={event => fitTip(event.currentTarget)}
      onClick={event => { fitTip(event.currentTarget); setOpen(value => !value); }} onBlur={() => setOpen(false)}>
      <Icon aria-hidden="true" />
      <span className="ua-kind-tip-text" aria-hidden="true">{label}</span>
    </button>
  );
}
/**
 * A small grey shield by the creator and stars when your saved copy's background scan finished
 * and found nothing. Hover or tap for what was checked; it never claims the skill is safe.
 */
function ScanTip({ scannedAt, yourCopy }: { scannedAt: string; yourCopy: boolean }) {
  const [open, setOpen] = useState(false);
  const day = new Date(scannedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  // On a library skill it's your installed copy that was scanned, not the library's.
  const label = `Team-safe · ${yourCopy ? "your copy scanned" : "scanned"} ${day}: no keys, personal details, internal addresses, hidden instructions or download-and-run commands found`;
  const button = useRef<HTMLButtonElement>(null);
  useTipFit(button, open, label);
  return (
    <button ref={button} type="button" className="ua-scan-tip" aria-label={label} data-open={open}
      onPointerEnter={event => fitTip(event.currentTarget)} onFocus={event => fitTip(event.currentTarget)}
      onClick={event => { fitTip(event.currentTarget); setOpen(value => !value); }} onBlur={() => setOpen(false)}
      onKeyDown={event => { if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); } }}>
      <ShieldUser aria-hidden="true" />
      <span className="ua-scan-tip-text" aria-hidden="true">{label}</span>
    </button>
  );
}
/**
 * Safety scan: how many of your skills the background scan found nothing in, then every other
 * skill by what stopped it, so nothing is hidden. Advisory only; it never says a skill is safe.
 */
function SafetyScan({ skills, status, ready, available, open, copy }: {
  skills: SkillDisplay[];
  /** Your saved copies loaded; without them there's nothing to report. */
  available: boolean;
  status: (skill: SkillDisplay) => SafetyStatus;
  ready: boolean;
  open: (skill: SkillDisplay) => void;
  /** Copies the note for your agent. */
  copy: (text: string) => void;
}) {
  if (!ready) return <div className="ua-account-page"><p className="ua-muted">Loading scan results…</p></div>;
  if (!available) return <Empty title="Scan results aren't available right now">They come from your synced skills. Try again in a moment.</Empty>;
  const results = skills.map(skill => ({ skill, ...status(skill) }));
  const clean = results.filter(result => result.group === "clean");
  const latest = clean.reduce((newest, result) => (result.scannedAt ?? "") > newest ? result.scannedAt! : newest, "");
  const flagged = results.filter(result => result.group === "flagged").map(result => ({ skill: result.skill, ...flaggedSkill(result.skill, result.flagged ?? []) }));
  return (
    <div className="ua-account-page ua-safety">
      <div className="ua-safety-summary">
        <ShieldUser aria-hidden="true" />
        <div>
          <strong>{clean.length} of {skills.length} skills are team-safe</strong>
          <p className="ua-muted">We found no keys, personal details, internal addresses, hidden instructions or
            download-and-run commands in them
            {latest ? ` · last scan ${new Date(latest).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}.
            It's a pattern check, not a guarantee.</p>
        </div>
      </div>
      {safetyGroups.map(({ group, title, help }) => {
        const items = results.filter(result => result.group === group);
        if (!items.length) return null;
        return (
          <section key={group} className="ua-safety-group">
            <div className="ua-safety-group-head">
              <h2>{title} <small>{items.length}</small></h2>
              {group === "flagged" && flagged.length > 1 && (
                <button type="button" className="ua-pill ua-primary" onClick={() => copy(agentReviewPrompt(flagged))}>
                  <Copy aria-hidden="true" />Copy all for your agent
                </button>
              )}
            </div>
            <p className="ua-muted">{help}</p>
            {group === "flagged" ? (
              <ul className="ua-safety-flagged">
                {flagged.map(item => (
                  <li key={item.skill.key}>
                    <div className="ua-safety-flagged-head">
                      <button type="button" className="ua-link" onClick={() => open(item.skill)}>{item.skill.name}</button>
                      <button type="button" className="ua-pill ua-safety-copy" onClick={() => copy(agentReviewPrompt([item]))}>
                        <Copy aria-hidden="true" />Copy for your agent
                      </button>
                    </div>
                    {item.findings.length > 0 && (
                      <ul className="ua-safety-findings">
                        {item.findings.map(finding => {
                          const info = findingInfo(finding);
                          return (
                            <li key={`${finding.path}:${finding.line}:${finding.rule}`}>
                              <span><strong>{info.title}</strong> <span className="ua-muted">· {findingPlace(finding)}</span></span>
                              <small className="ua-muted">{info.usuallyFine}</small>
                            </li>
                          );
                        })}
                        {item.more > 0 && <li className="ua-muted">And {item.more} more</li>}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <ul>
                {items.map(({ skill, note }) => (
                  <li key={skill.key}>
                    <button type="button" className="ua-link" onClick={() => open(skill)}>{skill.name}</button>
                    {note && <small className="ua-muted">{note}</small>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
/** A flagged skill for the page and the agent note: its findings once each, and where its flagged copies are installed. */
function flaggedSkill(skill: SkillDisplay, flagged: { key: string; findings: CloudScanFinding[]; more: number }[]): FlaggedSkill {
  const keys = new Set(flagged.map(entry => entry.key));
  const folders = (skill.installed?.sourceSkills ?? [])
    .filter(copy => copy.isCurrent !== false && keys.has(installationCloudKey(copy)))
    .map(skillFolder)
    .filter((folder): folder is string => !!folder);
  const seen = new Set<string>();
  const findings = flagged.flatMap(entry => entry.findings).filter(finding => {
    const id = `${finding.path}:${finding.line}:${finding.rule}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { name: skill.name, folders: [...new Set(folders)], findings, more: flagged.reduce((sum, entry) => sum + entry.more, 0) };
}
function CollectionCover({ src }: { src: string }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <img
      className="ua-collection-image"
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      data-loaded={loaded}
      ref={(img) => { if (img?.complete && img.naturalWidth) setLoaded(true); }}
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(false)}
    />
  );
}
function Menu({
  trigger,
  children,
  theme,
  label,
  side = "bottom",
  className = "",
  onCloseAutoFocus,
}: {
  trigger: ReactNode;
  children: ReactNode;
  theme: string;
  label: string;
  side?: "top" | "bottom";
  className?: string;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`ua-menu ua-theme ${className}`}
          data-theme={theme}
          aria-label={label}
          side={side}
          sideOffset={8}
          collisionPadding={12}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
function MenuItem({
  icon: Icon,
  children,
  onSelect,
  disabled,
  danger,
}: {
  icon?: LucideIcon;
  children: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <DropdownMenu.Item
      className="ua-menu-item"
      data-danger={danger || undefined}
      onSelect={onSelect}
      disabled={disabled}
    >
      {Icon && <Icon />}
      {children}
    </DropdownMenu.Item>
  );
}

/** The skill at the top of the Install and Remove pop-ups: avatar, name, creator and stars, centered. */
function PopupSkill({ name, skill }: { name: string; skill?: SkillDisplay }) {
  return <div className="ua-install-skill">
    <Avatar src={skill?.avatar} name={skill?.author || name} size="large" />
    <div>
      <strong>{name}</strong>
      {skill && (skill.author || skill.stars !== undefined) && <div className="ua-detail-meta">
        {skill.author && <span>@{skill.author}</span>}
        {skill.stars !== undefined && <span><Star />{starCount(skill.stars)}</span>}
      </div>}
    </div>
  </div>;
}

function ManagedSetHeader({ set, skills, choices, contributorChoices, management, theme, headingActions, open }: {
  set: PortalSet; skills: SkillDisplay[]; choices: SkillDisplay[]; management: UnifiedManagement; theme: string; headingActions: ReactNode;
  /** What a contributor can add: library skills and skills saved to My skills (by their saved copy). */
  contributorChoices: SkillDisplay[];
  /** Opens a skill's panel, where its scan result shows. */
  open: (skill: SkillDisplay) => void;
}) {
  // Private skills whose scan matched something, named before anyone installs the Set.
  // Sharing advice (the owner's email, say) isn't a warning for the people installing, as in SetItemScan.
  const worthALook = skills.filter(skill => skill.setItemScan && !installerView(skill.setItemScan).clean
    && (skill.setItemScan.status === "flagged" || installerView(skill.setItemScan).total > 0));
  const editable = set.role === "owner" && !set.hidden && !set.isFavorites;
  // A contributor adds their saved skills and library skills.
  const contributes = set.role === "invited" && !!set.canContribute && !set.hidden;
  const disabled = management.busy || management.blocked;
  // Skills people in the Set can't install, named up front so nobody finds out in the Mac app.
  const viewOnly = skills.filter(skill => skill.setItemViewOnly);
  const updates = set.items.filter(item => item.updateAvailable).length;
  const access = setAccessSummary(set);
  const VisibilityIcon = set.visibility === "public" ? Globe : set.visibility === "restricted" ? Lock : User;
  const count = set.itemCount ?? set.items.length;
  const installLink = set.isFavorites ? null : management.installLink?.(set) ?? null;
  const terminalCommand = set.isFavorites ? null : management.terminalCommand?.(set) ?? null;
  const descriptions = {
    public: "Anyone with the link can view this set.",
    restricted: "You and people granted email access.",
    private: "Just you, on your account.",
  };
  return <>
    <div className="ua-page-heading ua-set-heading ua-heading-filter">
      <div className="ua-set-identity">
        <div className="ua-set-hero" aria-hidden="true">
          {skills.length ? skills.slice(0, 3).map(skill => <Avatar key={skill.key} name={skill.name} src={skill.avatar} size="large" />)
            : <span className="ua-avatar ua-avatar-large"><Folder /></span>}
        </div>
        <div><h1>{set.name}</h1><p>{count} {count === 1 ? "skill" : "skills"} &middot; {access.label}</p></div>
      </div>
      <div className="ua-set-heading-controls">
      {editable && <IconButton label="Rename set" disabled={disabled} onClick={() => management.rename(set)}><Pencil /></IconButton>}
      {editable ? <Menu theme={theme} label="Set visibility" trigger={
        <button type="button" className="ua-pill" disabled={disabled} aria-label={`Set visibility: ${visibilityLabels[set.visibility]}`}>
          <VisibilityIcon /><span className="ua-set-visibility-label">{visibilityLabels[set.visibility]}</span><ChevronDown />
        </button>
      }>
        {(["public", "restricted", "private"] as const).map(value => <MenuItem key={value} disabled={disabled}
          onSelect={() => management.visibility(set, value)}>
          <span className="ua-visibility-check">{set.visibility === value && <Check />}</span>
          <span className="ua-visibility-option"><strong>{visibilityLabels[value]}</strong><span>{descriptions[value]}</span></span>
        </MenuItem>)}
      </Menu> : <span className="ua-muted">{visibilityLabels[set.visibility]}</span>}
      </div>
    </div>
    {!set.isFavorites && <div className="ua-set-access-bar">
      <div className="ua-set-people" aria-label={`Set access: ${access.label}`}>
        {access.people.slice(0, 5).map((person, index) => <span key={`${index}:${person}`} className="ua-member-initial" title={index === 0 ? `${person} (owner)` : person}>
          {person.slice(0, 2).toUpperCase()}
        </span>)}
        {access.people.length > 5 && <span className="ua-member-initial">+{access.people.length - 5}</span>}
      </div>
      {editable && <button type="button" className="ua-pill ua-invite" disabled={disabled} onClick={() => management.access(set)}>Invite</button>}
    </div>}
    <div className="ua-set-actions">
      {(editable || contributes) && <>
        <button className="ua-pill ua-primary ua-set-add" type="button" disabled={disabled}
          onClick={() => management.add([], set, editable ? choices : contributorChoices)}>Add Skills</button>
      </>}
      {installLink && !disabled && <a className="ua-pill ua-set-action" href={installLink} title="Install this Set with the omgskills Mac app">
        <Download /><span>Install on Mac</span></a>}
      {terminalCommand && management.copyCommand && <button type="button" className="ua-pill ua-set-action" aria-label="Copy install command"
        title={`Installs this Set from a terminal on Windows, Linux or Mac: ${terminalCommand}`} onClick={() => management.copyCommand?.(set)}>
        <SquareTerminal /><span>Copy command</span></button>}
      <IconButton label="Copy link" onClick={() => management.copyLink(set)}><Copy /></IconButton>
      {set.hidden && <span className="ua-muted">Hidden from other people</span>}
      {set.role === "owner" && !set.isFavorites && <Menu theme={theme} label="Set options" trigger={<IconButton label="Set options" disabled={disabled}><MoreHorizontal /></IconButton>}>
        {/* Updates are automatic unless the owner chose otherwise, so the setting sits here, not in the header. */}
        {editable && set.updatePolicy && management.updatePolicy && <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className="ua-menu-item" disabled={disabled} aria-label={`Updates: ${updatePolicyLabels[set.updatePolicy]}`}>
            {set.updatePolicy === "frozen" ? <Snowflake /> : <RefreshCw />}Updates: {updatePolicyLabels[set.updatePolicy]}<ChevronRight className="ua-menu-sub-chevron" />
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent className="ua-menu ua-theme" data-theme={theme} aria-label="Set updates" sideOffset={4} collisionPadding={12}>
              {updatePolicies.map(value => <MenuItem key={value} disabled={disabled}
                onSelect={() => management.updatePolicy!(set, value)}>
                <span className="ua-visibility-check">{set.updatePolicy === value && <Check />}</span>
                <span className="ua-visibility-option"><strong>{updatePolicyLabels[value]}</strong><span>{updatePolicyDescriptions[value]}</span></span>
              </MenuItem>)}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>}
        {management.history && <MenuItem icon={History} onSelect={() => management.history!(set)}>Set history</MenuItem>}
        <MenuItem icon={EyeOff} disabled={disabled} onSelect={() => management.moderate(set)}>{set.hidden ? "Restore set" : "Hide set"}</MenuItem>
        {management.deleteSet && <MenuItem icon={Trash2} danger disabled={disabled} onSelect={() => management.deleteSet!(set)}>Delete set</MenuItem>}
      </Menu>}
      {headingActions}
    </div>
    {editable && management.reviewUpdates && updates > 0 && <div className="ua-set-update-note" role="status">
      <RefreshCw aria-hidden="true" />
      <span>{set.updatePolicy === "auto"
        // Automatic Sets only show what the safety scan held back: it found something, or couldn't finish.
        ? `${updates === 1 ? "A new version of 1 skill needs" : `New versions of ${updates} skills need`} a look: the safety scan found something or couldn't finish. People in this Set get ${updates === 1 ? "it" : "them"} only if you update.`
        : `${updates === 1 ? "1 skill has" : `${updates} skills have`} a newer version. People in this Set get it after you update.`}</span>
      <button type="button" className="ua-pill" disabled={disabled} onClick={() => management.reviewUpdates!(set)}>Review</button>
    </div>}
    {viewOnly.length > 0 && <p className="ua-set-scan-note ua-set-view-only-note">
      <PackageQuestionMark aria-hidden="true" />
      <span>{set.role === "owner" ? `People in this Set can't install ${viewOnly.length === 1 ? "1 skill" : `${viewOnly.length} skills`}`
        : `${viewOnly.length === 1 ? "1 skill" : `${viewOnly.length} skills`} can't be installed`}:{" "}
        {viewOnly.map((skill, index) => <span key={skill.key}>
          <button type="button" className="ua-link" onClick={() => open(skill)}>{skill.name}</button>
          {index < viewOnly.length - 1 ? ", " : ""}
        </span>)}.{set.role === "owner" ? " Open one to see why and how to fix it." : ""}</span>
    </p>}
    {worthALook.length > 0 && <p className="ua-set-scan-note">
      <ShieldAlert aria-hidden="true" />
      <span>{worthALook.length === 1 ? "1 skill is" : `${worthALook.length} skills are`} worth a look before you install:{" "}
        {worthALook.map((skill, index) => <span key={skill.key}>
          <button type="button" className="ua-link" onClick={() => open(skill)}>{skill.name}</button>
          {index < worthALook.length - 1 ? ", " : ""}
        </span>)}. Most matches turn out fine.</span>
    </p>}
  </>;
}
export function Modal({
  title,
  label,
  close,
  theme,
  children,
  className = "",
}: {
  title: string;
  label?: string;
  close: () => void;
  theme: string;
  children: ReactNode;
  className?: string;
}) {
  const trigger = useRef(document.activeElement as HTMLElement | null);
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="ua-overlay" data-theme={theme} />
        <Dialog.Content
          className={`ua-modal ua-theme ${className}`}
          data-theme={theme}
          aria-describedby={undefined}
          aria-label={label}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (trigger.current?.isConnected) trigger.current.focus();
          }}
        >
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Close asChild>
            <IconButton label="Close dialog">
              <X />
            </IconButton>
          </Dialog.Close>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
function Empty({
  title = "Nothing here yet",
  children,
}: {
  title?: string;
  children?: ReactNode;
}) {
  return (
    <div className="ua-empty">
      <SearchX />
      <h2>{title}</h2>
      {children && <p>{children}</p>}
    </div>
  );
}
/** The agents a skill is in, with their logos, for the skill panel. */
// Only the app's first mount on a page load counts as a direct visit; remounts (sign in/out) don't.
let pageEntryMounted = false;

const categoryIcons: Record<string, LucideIcon> = {
  "Design system": Palette,
  SwiftUI: Smartphone,
  React: Atom,
  "App Store": Laptop,
  Remotion: CirclePlay,
  "Landing page": PanelsTopLeft,
  Brand: Star,
  Blog: Newspaper,
  SEO: SearchCheck,
  Scraping: Globe,
  "Social media": Users,
  "Market research": Target,
  "Code review": GitBranch,
  Playwright: ListChecks,
  Debugging: Bug,
  "API design": Braces,
  Refactoring: RefreshCw,
  "Security audit": ShieldCheck,
  "Deep research": FileSearch,
  "MCP server": Server,
  PDF: FileText,
  Deck: Presentation,
  Humanizer: UserCheck,
  Excel: Table,
};

export function UnifiedApp({
  data,
  catalog,
  nav,
  navigate,
  linkHref,
  signedIn,
  onSession,
  onFavorite,
  onCreateSet,
  onMembership,
  onVisibility,
  state,
  retry,
  refresh,
  previewBar,
  publicStatus,
  readOnlyAccount = false,
  onSignIn,
  management,
  accountPages,
  accountDeletion,
  savedSkillMd,
  sharedSkillMd,
  savedVersions,
  cloud,
  additions,
  chooseLibraryMatch,
  libraryMatchDetails,
  mySkillsLoading = false,
  publicInstallAction,
  onInstallCancel,
  supportedAccountViews,
  initialNotice = "",
}: Props) {
  // The Mac companion installs skills; elsewhere the copy command is the way to install.
  const [onMac] = useState(() => isMacDevice());
  const supportsView = (view: View) => !supportedAccountViews || isDiscovery(view) || supportedAccountViews.includes(view);
  // The Settings page's sections, in order; each old account page's address opens it at its section.
  const settingsViews: View[] = ["profile", "activity", "devices", "github", "mcp", "cloud"];
  const settingsLabels: Partial<Record<View, string>> = { profile: "Profile", cloud: "Sync", devices: "Devices", github: "GitHub sources", mcp: "MCP server", activity: "Activity" };
  const settingsSections = settingsViews.filter(view => supportsView(view)
    && (view === "profile" || view === "cloud" || !readOnlyAccount || !!accountPages));
  const [rail, setRail] = useState(false);
  const [trendingUpdated, setTrendingUpdated] = useState("");
  const [theme, setTheme] = useState<Theme>(() => storedTheme());
  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    saveTheme(next);
    setTheme(next);
  }
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerNavigating = useRef(false);
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  // Saved-only skills waiting on "Remove from My skills?"; hidden ones stay hidden while the change saves.
  const [removing, setRemoving] = useState<SkillDisplay[] | null>(null);
  // Skills on a Mac waiting on "Remove from: This device / This device and My skills".
  // names: on a Mac (the Mac app removes them). saved: picked in Edit too, but on no Mac (the website removes those).
  const [removingFromMac, setRemovingFromMac] = useState<{ names: string[]; skill?: SkillDisplay; saved?: SkillDisplay[] } | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const [dialog, setDialog] = useState<
    "new-set" | "membership" | "signin" | "add-skill" | null
  >(null);
  // "Add skill" starts with the GitHub link pasted in search, if any.
  const [addSkillLink, setAddSkillLink] = useState("");
  const [actionSkills, setActionSkills] = useState<SkillDisplay[]>([]);
  const [setName, setSetName] = useState("");
  const [notice, setNotice] = useState(initialNotice);
  // The agent picker opens from the Install button and closes when another skill is shown.
  const [installOpen, setInstallOpen] = useState(false);
  const [successNotice, setSuccessNotice] = useState("");
  useEffect(() => {
    if (!successNotice) return;
    const timer = setTimeout(() => setSuccessNotice(""), 3000);
    return () => clearTimeout(timer);
  }, [successNotice]);
  // Red confirmation, like the install one: removed from My skills, or gone from the Mac after the app deletes it.
  const [deletedNotice, setDeletedNotice] = useState("");
  useEffect(() => {
    if (!deletedNotice) return;
    const timer = setTimeout(() => setDeletedNotice(""), 3000);
    return () => clearTimeout(timer);
  }, [deletedNotice]);
  // Long descriptions start as their "Use when" summary.
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  // Per-Mac scan history stays behind "Show history" at the bottom of the panel.
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => { setInstallOpen(false); setDescriptionOpen(false); setHistoryOpen(false); }, [nav.selected]);
  // An old account page's address (Devices, GitHub sources, MCP, Sync) opens Settings at its section.
  // The page may still be loading (or its sections above still growing): look for the section for a few
  // seconds, and scroll to it once more after it appears.
  // Settings opens with Profile open and the rest closed; an old page's address also opens its own.
  const [settingsOpen, setSettingsOpen] = useState<string[]>(() => nav.view !== "profile" && settingsViews.includes(nav.view) ? ["profile", nav.view] : ["profile"]);
  useEffect(() => {
    if (nav.view === "profile" || !settingsViews.includes(nav.view)) return;
    setSettingsOpen(open => open.includes(nav.view) ? open : [...open, nav.view]);
    const id = `settings-${nav.view}`;
    let again: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const look = setInterval(() => {
      const section = document.getElementById(id);
      if (section) {
        clearInterval(look);
        section.scrollIntoView({ block: "start" });
        again = setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 800);
      } else if (++tries > 40) clearInterval(look);
    }, 100);
    return () => { clearInterval(look); clearTimeout(again); };
  }, [nav.view]);
  const [showHidden, setShowHidden] = useState(false);
  // A skill opened straight from its address (search, shared link) starts as a full-width page;
  // one opened by a click in the app starts as the side panel. Either can switch with the expand button.
  const [detailExpanded, setDetailExpanded] = useState(() => !pageEntryMounted && !!nav.selected);
  useEffect(() => { pageEntryMounted = true; }, []);
  useEffect(() => { if (!nav.selected) setDetailExpanded(false); }, [nav.selected]);
  const [collectionPageIndex, setCollectionPageIndex] = useState(0);
  const [expandedSearchScope, setExpandedSearchScope] = useState<string | null>(null);
  const [submittedQuery, setSubmittedQuery] = useState<string | null>(null);
  const [wide, setWide] = useState(
    () => window.matchMedia("(min-width: 1024px)").matches,
  );
  // Phones swipe through every collection instead of paging with arrows.
  const [phone, setPhone] = useState(
    () => window.matchMedia("(max-width: 759px)").matches,
  );
  const main = useRef<HTMLElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const models = useMemo(() => skillDisplays(data, catalog), [data, catalog]);
  // Sets still match skills no Mac reports any more; the lists, agents and counts show only what Macs have now.
  const everMine = signedIn ? models.mine : [];
  const mine = useMemo(() => (signedIn ? liveMine(models.mine) : []), [signedIn, models]);
  const cloudRows = useMemo(() => new Map(cloud && signedIn
    ? cloudSkillRows(cloud.state, data.skills).map(row => [row.key, row]) : []), [cloud, signedIn, data.skills]);
  const cloudRow = (skill: SkillDisplay) => cloudRows.size && (skill.installed || skill.cloudKey) ? skillCloudRow(cloudRows, savedSkillKeys(skill)) : null;
  // My skills is every skill you have: the ones on your Macs, then the ones kept only in your account.
  const notInstalled = useMemo(() => notInstalledSkills([...cloudRows.values()], mine, everMine, savedSkillKeys), [cloudRows, mine, everMine]);
  const added = useMemo(() => additions ? addedSkills(additions.skills, models.library, mine) : [], [additions, models, mine]);
  const notInstalledAll = useMemo(() => [...notInstalled, ...added.filter(skill =>
    !notInstalled.some(other => other.catalogId === skill.catalogId))], [notInstalled, added]);
  const allMine = useMemo(() => [...mine, ...notInstalledAll], [mine, notInstalledAll]);
  // A contributor adds library skills and saved skills (an installed one by the copy it's saved as); not Mac-only ones.
  const contributorChoices = useMemo(() => allMine.flatMap(skill => {
    if (skill.catalogId || skill.cloudKey) return [skill];
    const key = savedSkillKeys(skill).find(key => cloudRows.get(key)?.savedAt);
    return key ? [{ ...skill, cloudKey: key }] : [];
  }), [allMine, cloudRows]);
  // Discover's quiet "In My skills" tag: library skills My skills has (on a Mac, saved or added).
  const mineCatalogIds = useMemo(() => new Set(allMine.flatMap(skill => skill.catalogId ?? [])), [allMine]);
  const inMine = (skill: SkillDisplay) => !!skill.installed || (!!skill.catalogId && mineCatalogIds.has(skill.catalogId));
  // Forget removed keys once the list no longer has them, so a skill added again shows.
  useEffect(() => { setRemoved(old => old.length && old.some(key => !allMine.some(skill => skill.key === key))
    ? old.filter(key => allMine.some(skill => skill.key === key)) : old); }, [allMine]);
  // The "Potential match" tag only where the picker can be used to answer it.
  const canChooseLibraryMatch = !!chooseLibraryMatch && !!libraryMatchDetails;
  const inMySkills = (catalogId: string | undefined) => !!catalogId && !!additions?.skills.some(skill => skill.catalogId === catalogId);
  const changeMySkills = (catalogId: string, add: boolean) => {
    if (!additions || additions.pending.includes(catalogId)) return;
    void additions[add ? "add" : "remove"](catalogId).then(
      () => setNotice(add ? "Added to My skills" : "Removed from My skills"),
      error => setNotice(error instanceof PortalApiError && [404, 409].includes(error.status) ? error.message : "Couldn't update My skills. Try again."));
  };
  const attentionLabel = (skill: SkillDisplay) => {
    const status = !discovery ? cloudRow(skill)?.status : undefined;
    return status && needsAttention(status) ? `, ${statusText[status]}` : "";
  };
  // Only an installed skill can be fixed on a Mac.
  const attention = mine.filter(skill => { const row = cloudRow(skill); return !!row && needsAttention(row.status); });
  const sources = useMemo(
    () => displaySourceNames(mine.flatMap((s) => s.installed?.sourceSkills.map((copy) => copy.source) ?? [])),
    [mine],
  );
  const setRows = management?.detail.set ? setSkillDisplays(management.detail.set, everMine, catalog.skills) : [];
  // Skills taken out of the Set drop out of the selection too.
  const setRowKeys = management?.detail.set ? setRows.map(row => row.key).join("\n") : null;
  useEffect(() => {
    if (setRowKeys === null) return;
    const keys = new Set(setRowKeys.split("\n"));
    setPicked(old => {
      const next = old.filter(key => !key.startsWith("set-item:") || keys.has(key));
      return next.length === old.length ? old : next;
    });
  }, [setRowKeys]);
  // A Discover skill counts as yours only while a Mac has it, so Favorites and Sets get a live copy.
  const library = useMemo(() => models.library.map((skill) =>
    signedIn ? liveSkill(skill) : { ...skill, installed: undefined }), [signedIn, models]);
  // An address can carry an ID that differs from the catalog's only by case (hosting lowercases
  // addresses). Use the loaded skill's real ID for the selection; the address itself is left alone
  // so a static library page keeps its own address and search tags.
  const resolvedDetailId = publicStatus && nav.selected.startsWith("catalog:") && publicStatus.detail === "ready"
    && publicStatus.detailId?.toLowerCase() === nav.selected.slice(8).toLowerCase() ? publicStatus.detailId : undefined;
  const selectedKey = resolvedDetailId ? `catalog:${resolvedDetailId}` : nav.selected;
  const pendingSelection: SkillDisplay | undefined = publicStatus && nav.selected.startsWith("catalog:")
    ? { key: selectedKey, catalogId: selectedKey.slice(8), name: "Skill details", description: "", author: "", githubUrl: null, tags: [] }
    : undefined;
  const selected = [...mine, ...notInstalledAll, ...library, ...setRows, ...everMine].find((s) => s.key === selectedKey
    || (nav.selected.startsWith("synced:") && s.key.startsWith("synced:")
      && s.installed?.allSkillIds.includes(nav.selected.slice(7)))) || pendingSelection;
  const detailOpen = useRef(false);
  detailOpen.current = !!selected;
  const remoteDetail = !!publicStatus && nav.selected.startsWith("catalog:");
  const detailPending = remoteDetail && publicStatus.detail !== "ready";
  // Keep the last skill rendered while the panel animates out after the selection clears.
  const closingDetail = useRef<{ skill: SkillDisplay; pending: boolean } | null>(null);
  if (selected) closingDetail.current = { skill: selected, pending: detailPending };
  const detail = selected ?? closingDetail.current?.skill;
  const selectedInstallations = detail?.installed?.sourceSkills ?? [];
  // A Set or Favorites row holds the saved copy; versions come from all of that skill's copies Macs have now.
  // Names sent to the Mac app to delete; the toast shows when the Mac's next check-in no longer has them.
  // The app asks first, so a canceled delete just expires.
  const macDeletes = useRef<{ names: string[]; everywhere: string[]; until: number } | null>(null);
  function deleteFromMac(names: string[], from?: "mac" | "everywhere") {
    // Adds to deletes still waiting, so an earlier one keeps its toast.
    const waiting = macDeletes.current && Date.now() <= macDeletes.current.until ? macDeletes.current : null;
    const everywhere = new Set(waiting?.everywhere ?? []);
    for (const name of names) from === "everywhere" ? everywhere.add(name) : everywhere.delete(name);
    macDeletes.current = { names: [...new Set([...(waiting?.names ?? []), ...names])], everywhere: [...everywhere], until: Date.now() + 10 * 60_000 };
    window.location.assign(removeFromMacLink(names, from));
  }
  // The website asks where to remove from; Macs that take that choice (build 44+) then just confirm.
  // Older Macs get the plain link and ask again themselves.
  const macTakesChoice = macTakesRemoveChoice(data.devices);
  function removeFromMac(names: string[], from: "mac" | "everywhere") {
    setRemovingFromMac(null);
    deleteFromMac(names, macTakesChoice ? from : undefined);
  }
  const onMacKey = [...new Set(mine.flatMap(skill => skill.installed ? [skill.installed.name.trim().toLowerCase()] : []))].sort().join("\n");
  const macSeen = macAppSeen(data.devices);
  useEffect(() => {
    const pending = macDeletes.current;
    if (!pending) return;
    if (Date.now() > pending.until) { macDeletes.current = null; return; }
    // No skills and no Mac means the list didn't load (or access ended); with the Mac there, it deleted the last one.
    if (!onMacKey && !macSeen) return;
    const still = new Set(onMacKey.split("\n"));
    const gone = pending.names.filter(name => !still.has(name.trim().toLowerCase()));
    if (!gone.length) return;
    pending.names = pending.names.filter(name => still.has(name.trim().toLowerCase()));
    const everywhere = gone.every(name => pending.everywhere.includes(name));
    pending.everywhere = pending.everywhere.filter(name => !gone.includes(name));
    if (!pending.names.length) macDeletes.current = null;
    const what = gone.length === 1 ? gone[0] : `${gone.length} skills`;
    setDeletedNotice(everywhere ? `Removed ${what} from My skills and your Mac` : `Deleted ${what} from your Mac`);
  }, [onMacKey, macSeen]);
  const liveCopiesOf = (skill: SkillDisplay) => skill.installed && (mine.find(mineSkill =>
    mineSkill.installed?.allSkillIds.includes(skill.installed!.id))?.installed ?? liveSkill(skill).installed);
  const detailLive = detail ? liveCopiesOf(detail) : undefined;
  const detailVersions = detailLive ? skillVersions(detailLive) : [];
  // Installed means a Mac has it now; the install card can still add it for the agent that doesn't.
  const installedAgents = [...new Set((detailLive?.sources ?? []).map(agentKind))].sort().join(",");
  const installedHere = !!detailLive;
  // A synced personal skill no Mac has installs from the account's saved copy (the Mac app checks it's kept).
  const savedInstall = !!(onMac && signedIn && (!readOnlyAccount || management) && detail?.cloudKey && !detail.catalogId);
  const missingAgent = installedHere && !(installedAgents.includes("claude") && installedAgents.includes("codex"));
  // The app installs any library skill, from Discover or My skills (Set rows keep the copy command).
  const addable = !!(signedIn && additions && detail?.catalogId && !installedHere && !detail.cloudKey
    && !inMySkills(detail.catalogId) && !inMine(detail));
  const canInstall = !!(onMac && signedIn && publicInstallAction && detail?.catalogId && !detail.setItemKind && !detail.installed?.isLocalOnly);
  // Skills the app can't install from the library (personal ones): the Mac app copies them across agents itself.
  const localAddAgent = !!(onMac && signedIn && (!readOnlyAccount || management) && missingAgent && !canInstall
    && macAddsAgent(data.devices));
  // An install that finishes changes where the skill is; close the card and drop its intent.
  // Same skill across regrouping: the library id stays put when a new agent's copy becomes the row's representative.
  const installSkillId = detail ? detail.catalogId ?? detail.key : undefined;
  const installDone = useRef({ agents: installedAgents, key: installSkillId });
  useEffect(() => {
    const before = installDone.current;
    if (before.agents === installedAgents && before.key === installSkillId) return;
    installDone.current = { agents: installedAgents, key: installSkillId };
    // Installed from this card: the same skill is on a new agent now, so say so.
    if (installOpen && detail && before.key === installSkillId
      && installedAgents.split(",").some(agent => agent && !before.agents.split(",").includes(agent))) {
      setSuccessNotice(`Installed ${detail.name}`);
    }
    if (before.agents === installedAgents) return;
    if (installOpen) onInstallCancel?.();
    setInstallOpen(false);
  }, [installedAgents, installOpen, onInstallCancel, detail, installSkillId]);
  const panelPending = selected ? detailPending : !!closingDetail.current?.pending;
  // List rows already carry the name and avatar; only the direct-link placeholder (no author) waits.
  const detailHeadingKnown = !!detail && !(panelPending && !detail.author);
  // A skill the person said is their own (signed in, with a name to show).
  const detailOwn = !!detail?.own && !detail.catalogId && signedIn && !!(data.profile.handle || data.profile.name);
  // Not in the library: the GitHub repo it came from names its creator.
  const detailGithubOwner = detail?.githubUrl?.match(/^https:\/\/github\.com\/([A-Za-z0-9-]+)\//)?.[1] ?? "";
  // Unknown: the key to make it theirs with (its name), from the server.
  // Not while the picker asks which library skill one of its copies is.
  const detailOwnKey = detail?.installed && !libraryMatchOf(detail.installed.sourceSkills.filter(copy => !copy.catalogSkillId?.trim()))
    ? detail.installed.sourceSkills.map(copy => copy.catalogOwnKey)
      .find((key): key is string => typeof key === "string" && /^n:[0-9a-f]{64}$/.test(key)) : undefined;
  // The skill whose "Make it mine" is saving: another skill opened meanwhile has its button ready.
  const [makingMine, setMakingMine] = useState("");
  async function makeMine(skillKey: string, key: string) {
    if (!chooseLibraryMatch) return;
    setMakingMine(skillKey);
    try {
      await chooseLibraryMatch(key, null);
      setSuccessNotice("Marked as Personal");
    } catch {
      setNotice("Couldn't save that. Try again.");
    } finally {
      setMakingMine(current => current === skillKey ? "" : current);
    }
  }
  const detailParagraphs = detail ? descriptionParagraphs(detail.description) : [];
  const detailSummary = detail ? descriptionSummary(detail.description) : null;
  const relatedSkills = detail?.author
    ? library
        .filter((skill) => skill.author === detail.author && skill.catalogId !== detail.catalogId)
        .slice(0, 3)
    : [];
  // Other creators' skills for the same job (the same list as the skill's library page); none shown twice.
  const otherCreatorSkills = detail?.relatedIds
    ? detail.relatedIds.flatMap((id) => library.find((skill) => skill.catalogId === id) ?? [])
        .filter((skill) => skill.author !== detail.author && !relatedSkills.some((more) => more.catalogId === skill.catalogId))
        .slice(0, 5)
    : [];
  const activeSet = signedIn
    ? management?.detail.set ?? data.sets.find((set) => set.id === nav.id)
    : undefined;
  // Shown when nothing installs it from here: what kind of skill it is, or why it can't be installed.
  const statusLabel = !detail || canInstall || savedInstall || (detail.installCommand && !canInstall) ? undefined
    : detail.setItemViewOnly ? "Can't be installed"
    : detail.setItemCloudShared ? cloudSharedLabel(detail, activeSet?.role)
    : detail.cloudKey || detail.added ? "Not installed" : detail.catalogId || detail.setItemKind === "catalog" ? "Library skill"
    : detail.own ? "Personal skill" : detailGithubOwner ? "From GitHub" : "Source unavailable";
  // Every skill says what kind it is, as a quiet icon at the end: from the public library (globe) or personal.
  // A skill that's neither (its source can't be found) gets a package-with-question-mark icon instead of a label.
  const kindLabel = !detail ? undefined : detail.catalogId || detail.setItemKind === "catalog" ? "Library skill"
    : detail.own ? "Personal skill" : detailGithubOwner ? "From GitHub"
    : statusLabel === "Source unavailable" ? "Source unavailable" : undefined;
  // From a GitHub repo but not the library: public (its creator is known), so the same globe.
  const KindIcon = kindLabel === "Library skill" || kindLabel === "From GitHub" ? Globe : kindLabel === "Personal skill" ? User
    : kindLabel === "Source unavailable" ? PackageQuestionMark : null;
  const collection = catalog.collections.find((item) => item.id === nav.id);
  const detailCollections = detail?.catalogId
    ? catalog.collections.filter((item) => item.skillIds.includes(detail.catalogId!))
    : [];
  const expanded = wide && detailExpanded;
  const collectionHeader = nav.view === "collection" && !nav.query ? collection : undefined;
  const showCollectionPager = nav.view === "discover" && !nav.query;
  const trendingHeader = nav.view === "top" && !nav.query;
  const sourceTrendingPage = !!publicStatus && trendingHeader;
  const sourceTrendingView = !!publicStatus && !nav.query.trim() && ["top", "discover"].includes(nav.view);
  const swipeCollections = showCollectionPager && phone;
  const collectionPage = discoverCollectionPage(catalog.collections, collectionPageIndex);
  const collectionsReady = !publicStatus || (publicStatus.metadata ?? publicStatus.list) === "ready";
  const creator = catalog.creators.find((item) => item.handle === nav.id);
  const creatorGroups = useMemo(() => discoveryCreatorGroups(catalog.creators), [catalog.creators]);
  const creatorHeader = nav.view === "creator" && !nav.query;
  const discovery = !signedIn || isDiscovery(nav.view);
  // In Discover, Add to set leaves the panel's action row when the row can't fit on one line.
  // The width it was dropped at is kept, so it comes back once there's room for it again.
  // The row node itself, so a remounted panel (closed and reopened, side panel or full width) is measured again.
  const [actionsRow, actionsRef] = useState<HTMLDivElement | null>(null);
  const [setDroppedAt, setSetDroppedAt] = useState<number | null>(null);
  const setFits = !discovery || setDroppedAt === null;
  const detailKey = detail?.key;
  useEffect(() => { setSetDroppedAt(null); }, [actionsRow, detailKey, discovery]);
  useEffect(() => {
    const row = actionsRow;
    if (!row || !discovery || typeof ResizeObserver === "undefined") return;
    const check = () => {
      const width = row.clientWidth;
      setSetDroppedAt(at => {
        if (at !== null) return width > at + 38 ? null : at;
        const icons = row.querySelector<HTMLElement>(".ua-detail-icons");
        const squeezed = [...row.querySelectorAll<HTMLElement>(":scope > .ua-pill")].some(pill => pill.scrollWidth > pill.clientWidth + 1);
        return (icons && icons.offsetHeight > 40) || squeezed ? width : null;
      });
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(row);
    return () => observer.disconnect();
  }, [actionsRow, detailKey, discovery, setDroppedAt === null]);
  // Developers is in both sidebars: opened from My skills, the sidebar stays on My skills.
  const sidebarMine = useRef(false);
  if (nav.view !== "developers") sidebarMine.current = !discovery;
  const sidebarDiscovery = discovery && !(nav.view === "developers" && signedIn && sidebarMine.current);
  const favorites = mine.filter((skill) => isFavorite(data, skill));
  const sets = signedIn
    ? data.sets.filter((set) => (!set.hidden || (showHidden && nav.view === "sets")) && !set.isFavorites)
    : [];
  // "Add skill" (GitHub link) is for your own My skills.
  // Signed-in accounts that can edit My skills (the live app always passes management).
  const findByGithubLink = signedIn && (!readOnlyAccount || !!management) ? additions?.findByGithubLink : undefined;
  const githubLinkSearch = !!findByGithubLink && looksLikeGithubLink(nav.query);
  const openAddSkill = (link = "") => { setAddSkillLink(link); setDialog("add-skill"); };
  const editableView =
    signedIn && (!readOnlyAccount || !!management) &&
    ["all", "favorites", "set"].includes(nav.view) &&
    (!activeSet || (activeSet.role === "owner" && !activeSet.hidden));
  const matchingMine = allMine.filter((skill) => matchesSearch(skill, nav.query) && (nav.source === "all" || skill.installed?.sources.includes(displaySourceName(nav.source))));
  const remoteRows = catalog.resultIds?.flatMap((id) => library.find((skill) => skill.catalogId === id) || []) || [];
  const matchingLibrary = publicStatus ? remoteRows : library.filter((skill) => matchesSearch(skill, nav.query));
  const privateSearch = readOnlyAccount && !discovery;
  const dataPage = nav.view === "data" && !nav.query.trim();
  const developersPage = nav.view === "developers" && !nav.query.trim();
  const publicList = !!publicStatus && !sourceTrendingView && !dataPage && !developersPage && (isDiscovery(nav.view) || (!privateSearch && !!nav.query.trim()));
  const setPage = !!management && ["set", "favorites"].includes(nav.view);
  const progressiveDiscover = publicList && nav.view === "discover" && !nav.query.trim();
  const metadataOnly = !nav.query.trim() && ["creators", "collections"].includes(nav.view);
  const publicListState = metadataOnly ? publicStatus?.metadata ?? publicStatus?.list : publicStatus?.list;
  const publicListError = metadataOnly ? publicStatus?.metadataError : publicStatus?.error;
  const listState = dataPage || developersPage || progressiveDiscover || sourceTrendingView ? "ready" : publicList ? publicListState : setPage && state === "ready" ? management.detail.state
    : nav.view === "all" && state === "ready" && mySkillsLoading ? "loading" : state;
  const myCountReady = state === "ready" && !mySkillsLoading;
  const canManage = !!management && !management.blocked && !management.busy;
  const editableSet = activeSet?.role === "owner" && !activeSet.hidden && !activeSet.isFavorites;
  const scopeKey = `${nav.view}:${nav.id}:${nav.query}:${nav.source}:${signedIn}`;
  const pageKey = `${nav.view}:${nav.id}`;
  const previousPage = useRef(pageKey);
  const accountNavigating = useRef(false);

  useEffect(() => {
    const changed = previousPage.current !== pageKey;
    previousPage.current = pageKey;
    // Page changes need a focus destination; search and detail dialogs own theirs.
    if (changed && !nav.selected) main.current?.focus({ preventScroll: true });
  }, [pageKey, nav.selected]);
  useEffect(() => {
    setEditing(false);
    setPicked([]);
    setDialog(null);
    setExpandedSearchScope(null);
    main.current?.scrollTo(0, 0);
  }, [scopeKey]);
  useEffect(() => {
    setSubmittedQuery(null);
  }, [nav.query, nav.view, nav.id, signedIn]);
  // One event per public search session, not per keystroke.
  const searching = isDiscovery(nav.view) && !!nav.query.trim();
  useEffect(() => {
    if (searching) trackEvent("App Search");
  }, [searching]);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 760px)");
    const change = () => {
      if (mq.matches) { drawerNavigating.current = true; setDrawerOpen(false); }
    };
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const change = () => setWide(mq.matches);
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 759px)");
    const change = () => setPhone(mq.matches);
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);
  // One toast at a time: a set change replaces any other toast still showing.
  const setToast = management?.toast?.id;
  useEffect(() => {
    if (!setToast) return;
    setNotice(""); setSuccessNotice(""); setDeletedNotice("");
  }, [setToast]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  function go(view: View, id = "") {
    if (!supportsView(view)) return;
    if (drawerOpen) { drawerNavigating.current = true; setDrawerOpen(false); }
    navigate({ view, id, query: "", selected: "", source: "all" });
  }
  // Addresses for real links (crawlable, open in a new tab); null keeps a button.
  function viewHref(view: View, id = "") {
    return linkHref && supportsView(view) ? linkHref({ view, id, query: "", selected: "", source: "all" }) : null;
  }
  function skillHref(skill: SkillDisplay) {
    return linkHref ? linkHref(openSkillNavigation(nav, skill)) : null;
  }
  // Only creators with their own page get a link to it; anyone else stays a button.
  function creatorHref(handle: string) {
    return catalog.creators.some(item => item.handle.toLowerCase() === handle.toLowerCase()) ? viewHref("creator", handle) : null;
  }
  function open(skill: SkillDisplay) {
    const trigger = document.activeElement as HTMLElement | null;
    if (!trigger?.closest(".ua-detail")) detailTrigger.current = trigger;
    if (skill.key.startsWith("catalog:")) trackEvent("App Skill Open");
    navigate(openSkillNavigation(nav, skill));
  }
  function trendingSkill(entry: SourceTrendingEntry): SkillDisplay | null {
    return entry.catalogId ? { key: `catalog:${entry.catalogId}`, catalogId: entry.catalogId, name: entry.name,
      author: entry.source.split("/")[0], description: "", githubUrl: null, tags: [] } : null;
  }
  function openTrending(entry: SourceTrendingEntry) {
    const skill = trendingSkill(entry);
    if (skill) open(skill);
  }
  function trendingHref(entry: SourceTrendingEntry) {
    const skill = trendingSkill(entry);
    return skill ? skillHref(skill) : null;
  }
  function leaderboardSkill(skill: LeaderboardSkill): SkillDisplay {
    return { key: `catalog:${skill.id}`, catalogId: skill.id, name: skill.name, author: skill.authorHandle,
      avatar: `https://github.com/${encodeURIComponent(skill.authorHandle)}.png?size=80`,
      description: "", githubUrl: skill.githubUrl, stars: skill.stars, tags: [] };
  }
  // Synced copies are deleted for good (every version, and from Sets); say so before it happens.
  function removeWarning(skills: SkillDisplay[]) {
    const rows = skills.flatMap(skill => { const row = skill.cloudKey ? cloudRow(skill) : null; return row ? [row] : []; });
    const one = skills.length === 1;
    if (!rows.length) return `${one ? "It's" : "They're"} taken out of My skills. You can add ${one ? "it" : "them"} again from the library.`;
    const versions = rows.reduce((total, row) => total + row.versionCount, 0);
    const sets = rows.reduce((total, row) => total + row.setCount, 0);
    return `This deletes ${one ? "its" : "their"} synced ${versions === 1 ? "copy" : `copies (${versions} versions)`} from your account. It can't be undone.${setsNote(sets)}`;
  }
  async function removeSaved(skills: SkillDisplay[]) {
    setRemoving(null);
    const keys = skills.map(skill => skill.key);
    setRemoved(old => [...old, ...keys]);
    setPicked(old => old.filter(key => !keys.includes(key)));
    // Removed from its open panel: the skill leaves the list now, so close the panel now (not after the request,
    // when the view may have changed).
    if (selected && keys.includes(selected.key) && !discovery) closeDetail();
    const results = await Promise.allSettled(skills.map(async skill => {
      if (skill.cloudKey && cloud?.remove) {
        await cloud.remove(skill.cloudKey);
        // The same library skill can also be in My skills as an addition; take that out too.
        if (skill.catalogId && additions && inMySkills(skill.catalogId)) await additions.remove(skill.catalogId);
      } else if (additions && skill.catalogId) await additions.remove(skill.catalogId);
      else throw new Error("unavailable");
    }));
    const failed = skills.filter((_, index) => results[index].status === "rejected");
    if (failed.length) {
      setRemoved(old => old.filter(key => !failed.some(skill => skill.key === key)));
      setNotice(failed.length === skills.length ? "Couldn't remove. Try again." : `Couldn't remove ${failed.map(skill => skill.name).join(", ")}. Try again.`);
    } else setDeletedNotice(`Removed ${skills.length === 1 ? skills[0].name : `${skills.length} skills`} from My skills`);

  }
  function closeDetail() {
    navigate({ ...nav, selected: "" });
  }
  // Installed skills go in Sets everywhere; the account's Sets also take saved ones (by library id or saved copy).
  function settable(skill: SkillDisplay) {
    return !!skill.installed || (!!management && !skill.setItemKind && !!(skill.catalogId || skill.cloudKey));
  }
  function addToSet(skills: SkillDisplay[]) {
    if (management) { management.add(skills); return; }
    if (readOnlyAccount) return;
    setActionSkills(skills);
    setDialog("membership");
  }
  function newSet(skills: SkillDisplay[] = []) {
    if (management) { management.create(skills); return; }
    if (readOnlyAccount) return;
    setActionSkills(skills);
    setSetName("");
    setDialog("new-set");
  }
  function changeQuery(query: string) {
    navigate({ ...nav, query, selected: "" }, true);
  }
  function signIn() {
    if (onSignIn) onSignIn();
    else setDialog("signin");
  }
  async function copySource(skill: SkillDisplay) {
    if (!skill.githubUrl) return;
    try {
      await navigator.clipboard.writeText(skill.githubUrl);
      setNotice("Source link copied");
    } catch {
      setNotice("Could not copy the link. Open the source instead.");
    }
  }
  async function copyInstall(skill: SkillDisplay) {
    if (!skill.installCommand) return;
    try {
      await navigator.clipboard.writeText(skill.installCommand);
      trackEvent("App Copy Install");
      setNotice("Install command copied");
    } catch {
      setNotice("Could not copy the install command.");
    }
  }
  async function copyAgentNote(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Copied. Paste it into your agent.");
    } catch {
      setNotice("Could not copy the note.");
    }
  }
  async function share(skill: SkillDisplay) {
    if (!skill.catalogId) return;
    const path = catalogSkillPath(skill.catalogId) ?? `?view=discover&skill=${encodeURIComponent(`catalog:${skill.catalogId}`)}`;
    const url = new URL(`/app/${path}`, window.location.origin).href;
    if (navigator.share) {
      try { await navigator.share({ title: `${skill.name} | omgskills`, url }); return; }
      catch (error) { if (error instanceof DOMException && error.name === "AbortError") return; }
    }
    try {
      await navigator.clipboard.writeText(url);
      setNotice("Skill link copied");
    } catch {
      setNotice("Could not copy the link.");
    }
  }
  const search = (mobile = false) => (
    <label className={`ua-search ${mobile ? "ua-search-mobile" : ""}`}>
      <Search />
      <span className="ua-sr">Search skills or creators</span>
      <input
        type="search"
        enterKeyHint="search"
        placeholder="Search skills"
        value={nav.query}
        onChange={(event) => changeQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || !nav.query.trim()) return;
          event.preventDefault();
          setSubmittedQuery(nav.query);
        }}
      />
    </label>
  );
  function navItem(
    view: View,
    label: string,
    Icon: LucideIcon,
    count?: number,
    id = "",
  ) {
    if (!supportsView(view)) return null;
    const active = !nav.query && (view === "creators"
      ? (nav.view === "creators" && nav.id === id) || (nav.view === "creator" && isCompany(nav.id, creator?.isCompany) === (id === "companies"))
      : nav.view === view && (view === "all" ? nav.id === id : !id || nav.id === id));
    return (
      <AppLink
        key={`${view}:${id}`}
        href={viewHref(view, id)}
        className="ua-nav-item"
        title={rail ? label : undefined}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        onActivate={() => go(view, id)}
      >
        <Icon />
        <span>{label}</span>
        {count !== undefined && <small>{count}</small>}
      </AppLink>
    );
  }
  const themeToggle = <IconButton
    label={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
    className="ua-icon ua-theme-toggle"
    onClick={toggleTheme}
  >{theme === "light" ? <Moon /> : <Sun />}</IconButton>;
  const accountMenu = (mobile = false) => (
    <Menu
      theme={theme}
      label="Account"
      side="top"
      className={mobile ? "ua-drawer-account-menu" : ""}
      onCloseAutoFocus={event => {
        if (!accountNavigating.current) return;
        accountNavigating.current = false;
        event.preventDefault();
        main.current?.focus({ preventScroll: true });
      }}
      trigger={
        <button
          type="button"
          className={`ua-account ${mobile ? "ua-account-mobile" : ""}`}
          aria-label="Account menu"
        >
          <Avatar name={data.profile.name} />
          <span>
            <strong>{data.profile.name.split(" ")[0]}</strong>
            <small>
              {sources.length} {sources.length === 1 ? "source" : "sources"}{!readOnlyAccount && ` · ${data.devices.length} ${data.devices.length === 1 ? "device" : "devices"}`}
            </small>
          </span>
          <ChevronsUpDown />
        </button>
      }
    >
      <div className="ua-menu-heading">
        <strong>{data.profile.name}</strong>
        <small>{data.profile.email}</small>
      </div>
      {/* Settings holds the account, its activity, sync, Devices, GitHub sources and MCP; Activity also opens from here.
          Agents and Safety scan stay apart. */}
      {settingsSections.length > 0 && <MenuItem icon={Settings} onSelect={() => goFromAccount(settingsSections[0])}>
        Settings
      </MenuItem>}
      {settingsSections.includes("activity") && <MenuItem icon={History} onSelect={() => goFromAccount("activity")}>
        Activity
      </MenuItem>}
      {supportsView("agents") && <MenuItem icon={Bot} onSelect={() => goFromAccount("agents")}>
        Agents <small>{sources.length}</small>
      </MenuItem>}
      {(!readOnlyAccount || accountPages) && supportsView("safety") && cloud && signedIn && <MenuItem icon={ShieldCheck} onSelect={() => goFromAccount("safety")}>
        Safety scan
      </MenuItem>}
      <DropdownMenu.Separator className="ua-separator" />
      <MenuItem
        icon={theme === "light" ? Moon : Sun}
        onSelect={toggleTheme}
      >
        {theme === "light" ? "Dark" : "Light"} appearance
      </MenuItem>
      <MenuItem icon={LogOut} onSelect={() => onSession(false)}>
        Sign out
      </MenuItem>
    </Menu>
  );

  function goFromAccount(view: View) {
    accountNavigating.current = nav.view !== view || !!nav.id || !!nav.query || !!nav.selected;
    go(view);
  }

  /** What an account page shows when the host has no panel for it (previews, signed out). */
  function accountFallback(view: View) {
    return <div className="ua-account-page">
{view === "activity" && <p className="ua-muted">What you do with your skills and Sets shows here.</p>}
{view === "agents" && (
                    <>
                      {sources.map((source) => (
                        <div className="ua-account-row" key={source}>
                          <Bot />
                          <strong>{source}</strong>
                          <span>
                            {
                              mine.filter((s) =>
                                s.installed?.sources.includes(source),
                              ).length
                            }{" "}
                            skills
                          </span>
                        </div>
                      ))}
                      <p className="ua-muted">
                        Agents your skills are installed in on your Macs. Remote
                        installation is not available here.
                      </p>
                    </>
                  )}
                  {view === "devices" &&
                    data.devices.map((device) => (
                      <div className="ua-account-row" key={device.id}>
                        <Monitor />
                        <span>
                          <strong>{device.name}</strong>
                          <small>Last activity: {device.lastActive}</small>
                        </span>
                        <span>{device.status}</span>
                      </div>
                    ))}
                  {view === "profile" && (
                    <>
                      <Avatar name={data.profile.name} size="large" />
                      <h2>{data.profile.name}</h2>
                      {data.profile.handle && <p>@{data.profile.handle}</p>}
                      <p>{data.profile.email}</p>
                      <p className="ua-muted">
                        {data.profile.published
                          ? "Public profile"
                          : "Unpublished profile"}
                      </p>
                    </>
                  )}
                  {view === "github" && (
                    <Empty
                      title={
                        data.privateSourceConnected
                          ? "GitHub source connected"
                          : "No private sources connected"
                      }
                    >
                      Connect a private GitHub source to add its skills to My skills.
                    </Empty>
                  )}
                  {view === "mcp" && (
                    <>
                      <Server />
                      <h2>My skills MCP</h2>
                      <code>{MY_SKILLS_MCP_URL}</code>
                      <p className="ua-muted">
                        Your own skills for your agents, read only. Sign in to omgskills when your agent asks.
                      </p>
                      <h2>Library MCP</h2>
                      <code>https://omgskills.com/mcp</code>
                      <p className="ua-muted">
                        Search the open library from any agent. No account needed.
                      </p>
                      <a
                        className="ua-link"
                        href="https://omgskills.com/developers/"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Connection instructions <ArrowUpRight />
                      </a>
                    </>
                  )}
                    </div>;
  }

  function renderRow(skill: SkillDisplay, rank?: number, compact = false) {
    const canSelect = editing;
    const liveCopies = !discovery ? liveCopiesOf(skill) : undefined;
    const versionCount = liveCopies ? skillVersions(liveCopies).length : 0;
    const fromSets = !discovery && skill.installed ? installedSetNames(skill.installed) : [];
    return (
      <div
        key={skill.key}
        className={`ua-row ${compact ? "ua-row-compact" : ""}`}
        data-selected={selected?.key === skill.key || (!!skill.added && selected?.key === `catalog:${skill.catalogId}`)}
        data-letter={!discovery && !compact ? railLetter(skill.name) : undefined}
      >
        {canSelect && (
          <input
            type="checkbox"
            aria-label={`Select ${skill.name}`}
            checked={picked.includes(skill.key)}
            onChange={() =>
              setPicked((old) =>
                old.includes(skill.key)
                  ? old.filter((id) => id !== skill.key)
                  : [...old, skill.key],
              )
            }
          />
        )}
        {rank && <span className="ua-rank">{rank}</span>}
        <AppLink
          href={canSelect ? null : skillHref(skill)}
          className="ua-row-main"
          onActivate={event =>
            canSelect
              ? setPicked((old) =>
                  old.includes(skill.key)
                    ? old.filter((id) => id !== skill.key)
                    : [...old, skill.key],
                )
              : event.detail < 2 ? open(skill) : undefined
          }
          aria-label={`Open ${skill.name}${versionCount > 1 ? `, ${versionCount} versions` : ""}${attentionLabel(skill)}`}
          aria-expanded={selected?.key === skill.key}
        >
          <Avatar src={skill.avatar} name={skill.author || skill.name} />
          <span className="ua-row-text">
            <span className="ua-row-heading">
              <span className="ua-row-name">{skill.name}</span>
              {!compact && !creatorHeader && (discovery || nav.query) && skill.author && (
                <span className="ua-row-author">@{skill.author}</span>
              )}
              {!discovery && <CloudAttention status={cloudRow(skill)?.status} />}
              {(skill.cloudKey || skill.added) && <span className="ua-row-versions" title="In My skills, not on any of your Macs">Not installed</span>}
              {skill.setItemViewOnly && <span className="ua-row-versions" title={viewOnlyText(skill, activeSet?.role)}>Can't install</span>}
              {skill.setItemAddedBy && <span className="ua-row-versions" title="Added to this Set by a contributor">
                {skill.setItemAddedBy === "you" ? "Added by you" : `Added by ${skill.setItemAddedBy}`}</span>}
              {versionCount > 1 && <span className="ua-row-versions" title="Your agents have different versions of this skill">
                {versionCount} versions
              </span>}
              {/* Before the phone-only stars, so it stays by the name. */}
              {discovery && signedIn && inMine(skill) && <span className="ua-mine-tag">My skills</span>}
              {!discovery && canChooseLibraryMatch && potentialMatch(skill) && <span className="ua-match-tag" title="May be a library skill: open it to say which one, or that it's your own">Potential match</span>}
              {skill.stars !== undefined && (
                <span className="ua-row-stars ua-row-stars-mobile" aria-label={`${starCount(skill.stars)} stars`}>
                  <Star aria-hidden="true" />{starCount(skill.stars)}
                </span>
              )}
            </span>
            <span className="ua-row-description">
              {compact
                ? <>
                    {skill.author && `@${skill.author}`}
                    {skill.stars !== undefined && <>
                      {skill.author && <span className="ua-trending-separator" aria-hidden="true"> · </span>}
                      <span className="ua-trending-stars" aria-label={`${starCount(skill.stars)} stars`}>
                        <Star aria-hidden="true" />{starCount(skill.stars)}
                      </span>
                    </>}
                  </>
                : skill.description || "No description available"}
            </span>
            {fromSets.length > 0 && <span className="ua-row-description" title={`From Set: ${fromSets.join(", ")}`}>
              From Set: {fromSets.join(", ")}
            </span>}
          </span>
        </AppLink>
        {!canSelect &&
          (discovery || nav.query || compact ? (
            <>
              <span className="ua-row-stars">
                {!compact && skill.stars !== undefined && (
                  <>
                    <Star />
                    {starCount(skill.stars)}
                  </>
                )}
              </span>
              <AppLink
                href={skillHref(skill)}
                className="ua-pill ua-link ua-row-open"
                aria-label={`Open ${skill.name} details`}
                title={`Open ${skill.name} details`}
                onActivate={event => { if (event.detail < 2) open(skill); }}
              >
                <ChevronRight aria-hidden="true" />
              </AppLink>
            </>
          ) : (
            <Menu
              theme={theme}
              label={`${skill.name} actions`}
              trigger={
                <IconButton label={`Actions for ${skill.name}`}>
                  <MoreHorizontal />
                </IconButton>
              }
            >
              <MenuItem icon={BookOpen} onSelect={() => open(skill)}>
                View details
              </MenuItem>
              {(!readOnlyAccount || management) && settable(skill) && <MenuItem icon={ListPlus} disabled={!!management && !canManage} onSelect={() => addToSet([skill])}>
                Add to set
              </MenuItem>}
              {(!readOnlyAccount || management) && skill.installed && <><MenuItem icon={Heart} disabled={!!management && !canManage} onSelect={() => management ? management.favorite(skill) : onFavorite(skill)}>
                {isFavorite(data, skill)
                  ? "Remove from favorites"
                  : "Add to favorites"}
              </MenuItem>
              </>}
              {management && skill.setItemId && activeSet && (editableSet || (activeSet.isFavorites && activeSet.role === "owner")
                || (skill.setItemRemovable && !activeSet.hidden)) && <MenuItem icon={X} disabled={!canManage} onSelect={() => management.remove(activeSet, [skill])}>
                Remove from set
              </MenuItem>}
              {management?.shareSynced && skill.setItemId && skill.setItemSyncedCopyReady && activeSet && editableSet && <MenuItem icon={RefreshCw} disabled={!canManage} onSelect={() => management.shareSynced!(activeSet, skill.setItemId!)}>
                Share synced version
              </MenuItem>}
              {/* Updating goes through the review, so the owner sees what changed and the scan first. */}
              {management?.reviewUpdates && skill.setItemId && skill.setItemUpdateAvailable && activeSet && editableSet && <MenuItem icon={RefreshCw} disabled={!canManage} onSelect={() => management.reviewUpdates!(activeSet)}>
                Review newer version
              </MenuItem>}
              {!management?.reviewUpdates && management?.updateItem && skill.setItemId && skill.setItemUpdateAvailable && activeSet && editableSet && <MenuItem icon={RefreshCw} disabled={!canManage} onSelect={() => management.updateItem!(activeSet, skill.setItemId!)}>
                Update to newest saved version
              </MenuItem>}
              {management && skill.setItemId && activeSet && editableSet && <>
                <MenuItem icon={ArrowUp} disabled={!canManage || activeSet.items[0]?.id === skill.setItemId} onSelect={() => management.reorder(activeSet, skill.setItemId!, -1)}>Move up</MenuItem>
                <MenuItem icon={ArrowDown} disabled={!canManage || activeSet.items.at(-1)?.id === skill.setItemId} onSelect={() => management.reorder(activeSet, skill.setItemId!, 1)}>Move down</MenuItem>
              </>}
              {skill.added && additions && <MenuItem icon={X} onSelect={() => changeMySkills(skill.catalogId!, false)}>
                Remove from My skills
              </MenuItem>}
              <MenuItem
                icon={Copy}
                onSelect={() => void copySource(skill)}
                disabled={!skill.githubUrl}
              >
                Copy source link
              </MenuItem>
              {(!readOnlyAccount || management) && liveCopies && versionCount > 1 && <MenuItem icon={RefreshCw}
                onSelect={() => window.location.assign(matchVersionsLink(liveCopies.name))}>
                Make versions match…
              </MenuItem>}
              {(!readOnlyAccount || management) && liveCopies && <MenuItem icon={Trash2} danger
                onSelect={() => setRemovingFromMac({ names: [liveCopies.name], skill })}>
                Remove…
              </MenuItem>}
            </Menu>
          ))}
      </div>
    );
  }
  function rows(skills: SkillDisplay[], ranked = false) {
    return skills.length ? (
      <div className="ua-list">
        {skills.map((skill, i) => renderRow(skill, ranked ? i + 1 : undefined))}
      </div>
    ) : (
      <Empty title={nav.query ? "Nothing matches" : publicStatus && nav.view === "creator" ? "Creator not found"
        : publicStatus && nav.view === "collection" ? "Collection not found" : "No skills here yet"}>
        {nav.query
          ? "Try a creator or a task."
          : publicStatus && nav.view === "creator" ? `No creator called @${nav.id} is in the catalog.`
          : publicStatus && nav.view === "collection" ? "This collection doesn't exist or was removed."
          : nav.view === "all" && !nav.id && !nav.show && nav.source === "all"
            ? "Connect the Mac app to bring in skills from your Mac, add one from a GitHub link or a folder, or explore the library."
          : "Explore the library for your next useful skill."}
      </Empty>
    );
  }
  function SectionHeading({
    title,
    action,
    href = null,
  }: {
    title: string;
    action?: () => void;
    href?: string | null;
  }) {
    return (
      <div className="ua-section-heading">
        <h2>{title}</h2>
        {action && (
          <AppLink href={href} className="ua-link" onActivate={action}>
            See all <ChevronRight />
          </AppLink>
        )}
      </div>
    );
  }
  // Called as functions, not <Components>: inner components remount (and replay their
  // entrance fade and image loads) on every render of UnifiedApp.
  function CollectionCards({ items = catalog.collections, swipe = false }: { items?: CatalogDisplay["collections"]; swipe?: boolean }) {
    return (
      <div className={`ua-collections${swipe ? " ua-collections-swipe" : ""}`}>
        {items.map((item) => (
          <AppLink
            className="ua-collection"
            key={item.id}
            href={viewHref("collection", item.id)}
            onActivate={() => go("collection", item.id)}
          >
            {item.imageUrl && <CollectionCover key={item.imageUrl} src={item.imageUrl} />}
            <span className="ua-avatar-stack">
              {item.authors ? item.authors.map((author) => (
                <Avatar key={author.handle} src={author.avatar} name={author.handle} size="medium" />
              )) : [
                ...new Map(
                  library
                    .filter((skill) => item.skillIds.includes(skill.catalogId!))
                    .map((skill) => [skill.author, skill]),
                ).values(),
              ]
                .slice(0, 3)
                .map((skill) => (
                  <Avatar
                    key={skill.author}
                    src={skill.avatar}
                    name={skill.author}
                    size="medium"
                  />
                ))}
            </span>
            <span className="ua-collection-copy">
              <small>Collection</small>
              <strong>{item.name}</strong>
              <span>{item.description}</span>
            </span>
          </AppLink>
        ))}
      </div>
    );
  }

  function publicSection(section: "metadata" | "list", label: string, children: ReactNode) {
    const status = section === "metadata" ? publicStatus?.metadata ?? publicStatus?.list : publicStatus?.list;
    const error = section === "metadata" ? publicStatus?.metadataError : publicStatus?.error;
    if (status === "loading") return <div className="ua-skeletons" role="status" aria-label={`Loading ${label}`}>
      {Array.from({ length: 3 }, (_, i) => <div key={i} />)}
    </div>;
    return <>
      {error && <div className="ua-toolbar" role="status">
        <span className="ua-muted">{status === "ready" ? "Could not refresh. Showing saved results." : error}</span>
        <button type="button" className="ua-pill" onClick={publicStatus?.retry}>Retry {label}</button>
      </div>}
      {status !== "error" && children}
    </>;
  }
  function CreatorList({ items, limit }: { items: CatalogDisplay["creators"]; limit?: number }) {
    const shown = limit === undefined ? items : featuredProfiles(items, limit);
    return (
      <div className="ua-creators">
        {shown.map((item) => (
          <AppLink
            className="ua-creator"
            key={item.handle}
            href={viewHref("creator", item.handle)}
            onActivate={() => go("creator", item.handle)}
          >
            <Avatar src={item.avatar} name={item.name} size="medium" />
            <span>
              <strong>{item.name}</strong>
              <small>{item.tagline}</small>
            </span>
            <ChevronRight />
          </AppLink>
        ))}
      </div>
    );
  }
  function CategoryList({ groups = catalog.categories }: { groups?: CatalogDisplay["categories"] }) {
    return (
      <div className="ua-categories">
        {groups.map((group) => (
          <div key={group.label}>
            {groups.length > 1 && <h3>{group.label}</h3>}
            <div>
              {group.items.map((item) => {
                const Icon = categoryIcons[item] || Search;
                return (
                  <button
                    type="button"
                    key={item}
                    onClick={() => navigate({ view: "discover", id: "", query: item, selected: "", source: "all" })}
                  >
                    <Icon />
                    <span>{item}</span>
                    <ChevronRight />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    );
  }
  // With a skill open, the skill's name is the page's h1; the page or banner heading steps down.
  const BannerTitle = nav.selected ? "h2" : "h1";
  const top = catalog.trendingIds.flatMap(
    (id) => library.find((s) => s.catalogId === id) || [],
  );
  let visible = nav.view === "favorites" ? favorites : nav.view === "all" && nav.id === "attention" ? attention
    : nav.view === "all" ? byInstalled(allMine, nav.show) : mine;
  if (nav.view === "set")
    visible = activeSet
      ? everMine.filter((skill) => isMember(activeSet, skill.installed!))
          .map((skill) => { const live = liveSkill(skill); return live.installed ? live : skill; })
      : [];
  if (setPage) visible = setRows;
  if (nav.view === "top") visible = top;
  if (nav.view === "creator")
    visible = library.filter((skill) => skill.author === nav.id);
  if (nav.view === "collection")
    visible = library.filter((skill) =>
      collection?.skillIds.includes(skill.catalogId!),
    );
  if (nav.view === "category") {
    visible = library.filter((skill) => matchesSearch(skill, nav.id));
  }
  if (publicStatus && ["top", "creator", "collection", "category"].includes(nav.view)) visible = remoteRows;
  if (nav.source !== "all")
    visible = visible.filter((skill) =>
      skill.installed && displaySourceNames(skill.installed.sources).includes(displaySourceName(nav.source)),
    );
  // Removed from My skills: gone at once, before the change comes back.
  if (removed.length && !discovery) visible = visible.filter(skill => !removed.includes(skill.key));
  const origin = !isDiscovery(nav.view) && !setPage && nav.show && ["personal", "public", "unknown", "origin"].includes(nav.show) ? skillsByOrigin(visible) : null;
  if (origin && nav.show !== "origin") visible = nav.show === "personal" ? origin.personal : nav.show === "unknown" ? origin.unknown : origin.public;
  // My own lists are in name order, so a letter index can jump through them.
  const nameOrdered = !discovery && !setPage && ["all", "favorites", "set"].includes(nav.view) && listState === "ready";
  if (nameOrdered) visible = [...visible].sort(byName);
  const creators = !isDiscovery(nav.view) && !setPage && nav.show === "creator" ? skillsByCreator(visible) : null;
  // The letter index needs one A–Z list on screen: not search results, and not By origin or By creator groups.
  const railList = nameOrdered && !nav.query.trim() && nav.show !== "origin" && nav.show !== "creator";
  const attentionView = nav.view === "all" && nav.id === "attention";
  const titles: Record<View, string> = {
    all: attentionView ? "local only" : "my skills",
    favorites: "favorites",
    sets: "sets",
    discover: "Discover",
    data: "Data",
    developers: "Developers & Agents",
    top: publicStatus ? "Most installed" : "Top this week",
    creators: nav.id === "companies" ? "Companies" : "Creators",
    collections: "Collections",
    set: activeSet?.name || "Set not found",
    creator: creator?.name || nav.id,
    collection: collection?.name || (listState === "loading" ? "Collection" : "Collection not found"),
    category: nav.id,
    agents: "agents",
    devices: "settings",
    profile: "settings",
    github: "settings",
    cloud: "settings",
    safety: "Safety scan",
    mcp: "settings",
    activity: "settings",
  };
  const title = nav.query
    ? submittedQuery === nav.query ? `\u201c${nav.query.trim()}\u201d` : "Search results"
    : titles[nav.view];
  const meta = nav.query
    ? `Results for "${nav.query}"`
    : attentionView
      ? "These stay on your Mac and work as usual. Open one to see why."
    : nav.view === "all" && listState === "loading"
      ? "Loading skills\u2026"
    : nav.view === "all"
      ? notInstalledAll.length ? `${allMine.length} ${allMine.length === 1 ? "skill" : "skills"} · ${notInstalledAll.length} not installed` : `${mine.length} ${mine.length === 1 ? "skill" : "skills"} across ${sources.length} ${sources.length === 1 ? "source" : "sources"}`
      : nav.view === "discover"
        ? "Find skills to add to My skills."
        : nav.view === "favorites"
          ? "Your favorites are shared publicly."
          : nav.view === "set"
            ? activeSet?.description
            : nav.view === "collection"
              ? collection?.description
              : nav.view === "creator"
                ? creator?.tagline
                : nav.view === "top"
                  ? ["Most installed skills on skills.sh", trendingUpdated].filter(Boolean).join(" · ")
                  : "";
  const headingActions = listState === "ready" && !nav.query &&
    (editableView || (readOnlyAccount && signedIn && nav.view === "all")) ? (
    <div className="ua-heading-actions">
      {/* While editing, Done is in the bar at the bottom. */}
      {editableView && !editing && <button
        type="button"
        className="ua-pill"
        onClick={() => {
          setEditing(true);
          setPicked([]);
          closeDetail();
        }}
      >
        Edit
      </button>}
      {nav.source !== "all" && <button type="button" className="ua-pill" aria-label={`Stop showing only ${displaySourceName(nav.source)} skills`}
        onClick={() => navigate({ ...nav, source: "all" })}>{displaySourceName(nav.source)} <X aria-hidden="true" /></button>}
      {!setPage && <label className="ua-filter">
        <span className="ua-filter-label">Show</span>
        <select
          aria-label="Show skills"
          value={nav.show ?? "all"}
          onChange={(event) => {
            // A different set of rows: drop selections made in the old one and start at the top.
            setPicked([]);
            main.current?.scrollTo({ top: 0 });
            navigate({ ...nav, show: event.target.value === "all" ? undefined : event.target.value as SkillShow });
          }}
        >
          <option value="all">All</option>
          {nav.view === "all" && nav.id !== "attention" && <option value="installed">Installed</option>}
          {nav.view === "all" && nav.id !== "attention" && <option value="not-installed">Not installed</option>}
          <option value="personal">Personal</option>
          <option value="public">Public</option>
          <option value="unknown">Unknown</option>
          <option value="origin">By origin</option>
          <option value="creator">By creator</option>
        </select>
      </label>}
      {/* Last in the row, in blue. */}
      {findByGithubLink && nav.view === "all" && !nav.id && !editing && <button type="button" className="ua-pill ua-primary ua-add-skill-button"
        aria-label="Add skill" onClick={() => openAddSkill()}><Plus aria-hidden="true" /><span className="ua-add-skill-label">Add skill</span></button>}
    </div>
    ) : null;

  const catalogCount = publicList && publicStatus.page ?
    <span className="ua-muted ua-catalog-count" role="status" aria-live="polite">{publicStatus.loaded} of {publicStatus.page.total}</span> : null;
  const catalogNote = publicList && listState === "ready" ? publicStatus.note : "";
  const catalogSort = publicList && publicStatus.page && publicPageRequest(nav)?.name !== "list_trending" ? <label className="ua-filter ua-sort-filter" title="Sort skills">
    <ArrowUpDown className="ua-sort-icon" aria-hidden="true" />
    <span className="ua-filter-label">Sort</span>
    <select aria-label="Sort skills" value={nav.sort ?? "relevance"} onChange={event => navigate({ ...nav, sort: event.target.value as PublicSort })}>
      {publicSorts.map(value => <option key={value} value={value}>{({ relevance: "Relevance", trending: "Popular", stars: "Stars", updated: "Recently updated", added: "Recently added", name: "Name" })[value]}</option>)}
    </select>
  </label> : null;
  const catalogControls = publicList && publicStatus.page && !trendingHeader ? <div className="ua-catalog-controls">
    {!nav.query && catalogCount}
    {catalogSort}
  </div> : null;

  return (
    <div className="ua-theme ua-root" data-theme={theme}>
      {previewBar}
      <div
        className="ua-workspace"
        data-rail={rail}
        data-detail={!!selected && wide}
      >
        <aside className="ua-sidebar" aria-label="Main navigation">
          {/* The logo is home: My skills when signed in, Discover otherwise. */}
          <AppLink href={viewHref(signedIn ? "all" : "discover")} className="ua-brand" aria-label={signedIn ? "Go to My skills" : "Go to Discover"} onActivate={() => go(signedIn ? "all" : "discover")}>
            <span aria-hidden="true">👀</span>
            <strong>omgskills</strong>
          </AppLink>
          {signedIn && (
            <div className="ua-modes" role="group" aria-label="App mode">
              <button
                type="button"
                aria-pressed={!sidebarDiscovery}
                title="My skills"
                onClick={() => go("all")}
              >
                <User />
                <span>My skills</span>
              </button>
              <button
                type="button"
                aria-pressed={sidebarDiscovery}
                title="Discover"
                onClick={() => go("discover")}
              >
                <Compass />
                <span>Discover</span>
              </button>
            </div>
          )}
          {rail ? (
            <IconButton label="Expand search" onClick={() => setRail(false)}>
              <Search />
            </IconButton>
          ) : (
            search()
          )}
          <nav className="ua-nav">
            {sidebarDiscovery ? (
              <>
                {navItem("discover", "Discover", Compass)}
                {navItem("top", publicStatus ? "Most installed" : "Top this week", TrendingUp)}
                {navItem("creators", "Companies", Building2, undefined, "companies")}
                {navItem("creators", "Creators", Users)}
                {navItem("collections", "Collections", PlayingCardsFan)}
                {navItem("data", "Data", ChartNoAxesColumn)}
                {navItem("developers", "Developers", CodeXml)}
              </>
            ) : (
              <>
                {navItem("all", "All skills", User, myCountReady ? allMine.length : undefined)}
                {attention.length > 0 && navItem("all", "Local only", Laptop, attention.length, "attention")}
                {(!readOnlyAccount || management) && <>{navItem("favorites", "Favorites", Heart, management ? data.sets.find(set => set.isFavorites)?.itemCount ?? 0 : favorites.length)}
                {management && navItem("sets", "All sets", Shapes, sets.length)}
                <div className="ua-nav-group">
                  <small>Sets</small>
                  {sets.map((set) =>
                    navItem("set", set.name, Folder, undefined, set.id),
                  )}
                  <button
                    type="button"
                    className="ua-nav-item ua-muted"
                    title={rail ? "New set" : undefined}
                    onClick={() => newSet()}
                  >
                    <Plus />
                    <span>New set</span>
                  </button>
                </div>
                </>}
                {/* Your library over MCP lives on the Developers page too. */}
                <div className="ua-nav-group">{navItem("developers", "Developers", CodeXml)}</div>
              </>
            )}
          </nav>
          <div className="ua-sidebar-bottom">
            {themeToggle}
            <IconButton
              label={rail ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() => setRail(!rail)}
            >
              <PanelLeft />
            </IconButton>
          </div>
          {signedIn ? (
            <div className="ua-account-footer">{accountMenu()}</div>
          ) : (
            <div className="ua-account-footer">
              <p className="ua-muted ua-signin-pitch">Share skills across teams &amp; agents.</p>
              <button
                type="button"
                className="ua-pill ua-primary"
                onClick={signIn}
                data-humblytics="App Sign In"
              >
                <User />
                <span>Sign in</span>
              </button>
              {!publicInstallAction && <a
                className="ua-sidebar-download"
                href="/download"
                data-humblytics="App Get Mac App"
                target="_blank"
                rel="noreferrer"
                aria-label="Get the Mac app for Apple silicon, macOS 14 or later"
                title="omgskills Mac app 0.0.57 for Apple silicon, macOS 14 or later"
              ><span className="ua-apple-mark" aria-hidden="true">&#63743;</span><span>Get the Mac app</span></a>}
            </div>
          )}
        </aside>
        <div className="ua-content-column">
          <header className="ua-mobile-header">
            <AppLink href={viewHref(signedIn ? "all" : "discover")} className="ua-mobile-logo" aria-label={signedIn ? "Go to My skills" : "Go to Discover"}
              onActivate={() => go(signedIn ? "all" : "discover")}>👀</AppLink>
            {search(true)}
            {signedIn ? <Dialog.Root open={drawerOpen} onOpenChange={open => {
              if (open) drawerNavigating.current = false;
              setDrawerOpen(open);
            }}>
              <Dialog.Trigger asChild>
                <IconButton label="Open navigation" className="ua-icon ua-mobile-menu"><MenuIcon /></IconButton>
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="ua-drawer-overlay" />
                <Dialog.Content className="ua-drawer ua-theme" data-theme={theme} aria-describedby={undefined}
                  onCloseAutoFocus={event => {
                    if (drawerNavigating.current) {
                      event.preventDefault();
                      main.current?.focus({ preventScroll: true });
                      drawerNavigating.current = false;
                    }
                  }}>
                  <div className="ua-drawer-header">
                    <Dialog.Title className="ua-drawer-title">Navigation</Dialog.Title>
                    <Dialog.Close asChild><IconButton label="Close navigation"><X /></IconButton></Dialog.Close>
                  </div>
                  <nav aria-label="Mobile navigation">
                    {([
                      ["all", "My skills", User, true, ""],
                      ["favorites", "Favorites", Heart, false, ""],
                      ["sets", "Sets", Shapes, false, ""],
                      ["discover", "Discover", Compass, true, ""],
                      ["top", "Most installed", TrendingUp, false, ""],
                      ["creators", "Companies", Building2, false, "companies"],
                      ["creators", "Creators", Users, false, ""],
                      ["collections", "Collections", PlayingCardsFan, false, ""],
                      ["data", "Data", ChartNoAxesColumn, false, ""],
                      ["developers", "Developers", CodeXml, false, ""],
                    ] as const).filter(([view]) => supportsView(view)).map(([view, label, Icon, heading, id]) => <button type="button" key={`${view}:${id}`}
                      className={`ua-nav-item${heading ? " ua-drawer-section" : ""}`}
                      aria-current={(view === "creators"
                        ? (nav.view === view && nav.id === id) || (nav.view === "creator" && isCompany(nav.id, creator?.isCompany) === (id === "companies"))
                        : nav.view === view || (view === "sets" && nav.view === "set") || (view === "collections" && nav.view === "collection")) && !nav.query ? "page" : undefined}
                      onClick={() => go(view, id)}><Icon /><span>{label}</span></button>)}
                  </nav>
                  <div className="ua-drawer-profile">{themeToggle}{accountMenu(true)}</div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root> : (
              <button
                type="button"
                className="ua-pill ua-primary"
                onClick={signIn}
                data-humblytics="App Sign In"
              >
                Sign in
              </button>
            )}
          </header>
          <main className="ua-main" data-view={nav.view} data-editing={editing || undefined} ref={main} id="unified-main" tabIndex={-1} inert={!!selected && expanded}>
            <PullToRefresh scroller={main} enabled={phone && !picked.length && !management?.busy} onRefresh={refresh} />
            {railList && <AlphaRail scroller={main} letters={railLetters(visible)} count={visible.length} />}
            <div className="ua-content">
              {!collectionHeader && !creatorHeader && ((["creator", "collection", "category"].includes(nav.view) && !nav.query) ||
                (!signedIn && (nav.view !== "discover" || !!nav.query))) && (
                  <AppLink
                    href={viewHref("discover")}
                    className="ua-link ua-back"
                    onActivate={() => go("discover")}
                  >
                    <ArrowLeft />
                    Discover
                  </AppLink>
                )}
              {collectionHeader ? (
                <header className="ua-collection-banner">
                  {collectionHeader.imageUrl && <CollectionCover key={collectionHeader.imageUrl} src={collectionHeader.imageUrl} />}
                  <AppLink
                    href={viewHref("discover")}
                    className="ua-link ua-back"
                    onActivate={() => go("discover")}
                  >
                    <ArrowLeft />
                    Discover
                  </AppLink>
                  <div className="ua-collection-banner-copy">
                    <BannerTitle>{title}</BannerTitle>
                    {meta && <p>{meta}</p>}
                  </div>
                </header>
              ) : creatorHeader ? (
                <header className="ua-creator-banner">
                  <AppLink
                    href={viewHref("discover")}
                    className="ua-link ua-back"
                    onActivate={() => go("discover")}
                  >
                    <ArrowLeft />
                    Discover
                  </AppLink>
                  <div className="ua-creator-banner-identity">
                    <Avatar
                      key={nav.id}
                      name={title}
                      src={creator?.avatar || library.find((skill) => skill.author === nav.id)?.avatar}
                      size="large"
                    />
                    <div>
                      <BannerTitle>{title}</BannerTitle>
                      <p className="ua-creator-tagline">{meta && <span>{meta}</span>}<CreatorSocialLinks handle={nav.id} /></p>
                    </div>
                  </div>
                  <CreatorProfileDetails handle={nav.id} />
                </header>
              ) : management && nav.view === "set" && activeSet && management.detail.state === "ready" ?
                <ManagedSetHeader set={activeSet} skills={setRows} choices={allMine} contributorChoices={contributorChoices} management={management} theme={theme} headingActions={headingActions}
                  open={skill => navigate(openSkillNavigation(nav, skill))} /> : dataPage ? null : <div className={`ua-page-heading${headingActions ? " ua-heading-filter" : ""}${showCollectionPager ? " ua-heading-collections" : ""}${trendingHeader ? " ua-heading-trending" : ""}${nav.query ? " ua-heading-search" : ""}`}>
                <div>
                  <BannerTitle>{showCollectionPager ? <><span className="ua-visually-hidden">Agent skills for Claude &amp; Codex: </span>Today</> : title}</BannerTitle>
                  {meta && (nav.query ? <p className="ua-search-meta"><span>{meta}</span>{catalogCount}{catalogNote && <span role="status">{catalogNote}</span>}</p> : trendingHeader ? <p className="ua-search-meta"><span>{meta}</span>{catalogCount}</p> : <p>{meta}</p>)}
                </div>
                {headingActions}
                {nav.query && catalogSort}
                {showCollectionPager && !swipeCollections && (
                  <div className="ua-collection-controls" role="group" aria-label="Collection pages">
                    <IconButton
                      label="Previous collections"
                      aria-controls="ua-discover-collections"
                      disabled={!collectionsReady || collectionPage.index === 0}
                      onClick={() => setCollectionPageIndex(collectionPage.index - 1)}
                    >
                      <ChevronLeft />
                    </IconButton>
                    <IconButton
                      label="Next collections"
                      aria-controls="ua-discover-collections"
                      disabled={!collectionsReady || collectionPage.index === collectionPage.lastIndex}
                      onClick={() => setCollectionPageIndex(collectionPage.index + 1)}
                    >
                      <ChevronRight />
                    </IconButton>
                    <span className="ua-sr" role="status">
                      {collectionsReady && `Collections ${collectionPage.start} to ${collectionPage.end} of ${catalog.collections.length}`}
                    </span>
                  </div>
                )}
                {(!readOnlyAccount || management) && nav.view === "sets" && (
                  <button
                    type="button"
                    className="ua-pill"
                    disabled={!!management && !canManage}
                    onClick={() => newSet()}
                  >
                    <Plus />
                    New set
                  </button>
                )}
                {!readOnlyAccount && nav.view === "set" && activeSet && (
                  <Menu
                    theme={theme}
                    label="Set visibility"
                    trigger={
                      <button
                        type="button"
                        className="ua-pill"
                        disabled={activeSet.role !== "owner"}
                      >
                        {activeSet.visibility === "public" ? (
                          <Globe />
                        ) : (
                          <Lock />
                        )}
                        {visibilityLabels[activeSet.visibility]}
                        <ChevronDown />
                      </button>
                    }
                  >
                    {(["public", "restricted", "private"] as Visibility[]).map(
                      (value) => (
                        <MenuItem
                          key={value}
                          onSelect={() => onVisibility(activeSet.id, value)}
                          icon={
                            value === activeSet.visibility ? Check : undefined
                          }
                        >
                          {visibilityLabels[value]}
                        </MenuItem>
                      ),
                    )}
                  </Menu>
                )}
              </div>}
              {management?.notice && !detail && <p className="ua-muted" role="status">{management.notice}</p>}
              {setPage && management.detail.set && management.detail.error && <div className="ua-toolbar" role="status">
                <span className="ua-muted">Could not refresh. Showing the last loaded Set.</span>
                <button type="button" className="ua-pill" onClick={management.detail.retry}>Retry</button>
              </div>}
              {setPage && management.detail.catalog?.state === "loading" && <p className="ua-muted" role="status">Loading catalog details...</p>}
              {setPage && management.detail.catalog?.note && <div className="ua-toolbar" role="status">
                <span className="ua-muted">{management.detail.catalog.note}</span>
                {management.detail.catalog.state === "error" && <button type="button" className="ua-pill" onClick={management.detail.catalog.retry}>Retry catalog details</button>}
              </div>}
              {!nav.query && catalogControls}
              {!nav.query && catalogNote && <p className="ua-muted ua-catalog-note" role="status">{catalogNote}</p>}
              {publicList && !progressiveDiscover && !sourceTrendingPage && publicListError && listState === "ready" && <div className="ua-toolbar" role="status">
                <span className="ua-muted">Could not refresh. Showing saved results.</span>
                <button type="button" className="ua-pill" onClick={publicStatus.retry}>Retry</button>
              </div>}
              {githubLinkSearch ? (
                // A pasted GitHub link finds skills by where they live, not by words.
                <button type="button" className="ua-pill ua-primary ua-add-skill-offer"
                  onClick={() => openAddSkill(nav.query.trim())}><Plus aria-hidden="true" />Add skills from this GitHub link</button>
              ) : listState === "loading" ? (
                <div
                  className="ua-skeletons"
                  role="status"
                  aria-label="Loading skills"
                >
                  {Array.from({ length: 8 }, (_, i) => (
                    <div key={i} />
                  ))}
                </div>
              ) : listState === "error" ? (
                <Empty title="Skills couldn't be loaded">
                  {publicList && publicListError && <span>{publicListError}<br /></span>}
                  {setPage && <span>{management.detail.error}<br /></span>}
                  <button type="button" className="ua-pill" onClick={publicList ? publicStatus.retry : setPage ? management.detail.retry : retry}>
                    Try again
                  </button>
                </Empty>
              ) : nav.query && setPage ? rows(visible.filter(skill => matchesSearch(skill, nav.query))) : nav.query && privateSearch ? (
                  <section>
                    <SectionHeading title="In my skills" />
                    {signedIn ? (
                      rows(matchingMine)
                    ) : (
                      <p className="ua-muted">Sign in to see your skills.</p>
                    )}
                  </section>
              ) : nav.query ? (
                <div className="ua-search-results">
                  {matchingMine.length > 0 && <details className="ua-search-personal" key={scopeKey}
                    open={expandedSearchScope === scopeKey}
                    onToggle={event => setExpandedSearchScope(event.currentTarget.open ? scopeKey : null)}>
                    <summary className="ua-search-personal-toggle">
                      <span className="ua-search-personal-title">
                        In My skills
                        <span className="ua-search-personal-count">
                          {matchingMine.length} {matchingMine.length === 1 ? "skill" : "skills"}
                          <ChevronRight aria-hidden="true" />
                        </span>
                      </span>
                      <span className="ua-search-personal-hide">Hide</span>
                    </summary>
                    {rows(matchingMine)}
                  </details>}
                  <section className="ua-search-library">
                    {matchingMine.length > 0 && <h2 className="ua-search-library-label">In the library</h2>}
                    {matchingMine.length > 0 && !matchingLibrary.length ? (
                      <Empty title="No matches in the library">Try a creator or a task.</Empty>
                    ) : rows(matchingLibrary)}
                  </section>
                </div>
              ) : sourceTrendingPage ? (
                <SourceTrending onOpen={openTrending} entryHref={trendingHref} onLoad={feed => setTrendingUpdated(sourceTrendingUpdated(feed))} />
              ) : developersPage ? (
                <DevelopersPage />
              ) : dataPage ? (
                <DataPage creators={catalog.creators} onCreator={handle => go("creator", handle)} onSkill={skill => open(leaderboardSkill(skill))}
                  creatorHref={creatorHref} skillHref={skill => skillHref(leaderboardSkill(skill))} />
              ) : nav.view === "discover" ? (
                <>
                  <div id="ua-discover-collections">
                    {publicSection("metadata", "collections", CollectionCards({ items: swipeCollections ? catalog.collections : collectionPage.items, swipe: swipeCollections }))}
                  </div>
                  <section>
                    <SectionHeading
                      title={publicStatus ? "Most installed" : "Top this week"}
                      action={() => go("top")}
                      href={viewHref("top")}
                    />
                    {publicStatus ? <SourceTrending limit={9} grid onOpen={openTrending} entryHref={trendingHref} /> : publicSection("list", "trending skills", <div className="ua-trending">
                      {top
                        .slice(0, 9)
                        .map((skill, i) => renderRow(skill, i + 1, true))}
                    </div>)}
                  </section>
                  <section>
                    <SectionHeading
                      title="Companies"
                      action={() => go("creators", "companies")}
                      href={viewHref("creators", "companies")}
                    />
                    {publicSection("metadata", "companies", CreatorList({ items: creatorGroups.companies, limit: 9 }))}
                  </section>
                  <section>
                    <SectionHeading
                      title="Creators"
                      action={() => go("creators")}
                      href={viewHref("creators")}
                    />
                    {publicSection("metadata", "creators", CreatorList({ items: creatorGroups.creators, limit: 9 }))}
                  </section>
                  <section>
                    <SectionHeading title="Categories" />
                    {CategoryList({})}
                  </section>
                  <SiteFooter />
                </>
              ) : nav.view === "collections" ? (
                CollectionCards({})
              ) : nav.view === "creators" ? (
                CreatorList({ items: nav.id === "companies" ? creatorGroups.companies : creatorGroups.creators })
              ) : nav.view === "sets" ? (
                <div className="ua-set-list">
                  <label className="ua-hidden-filter"><input type="checkbox" checked={showHidden} onChange={event => setShowHidden(event.target.checked)} />Show hidden sets</label>
                  {sets.map((set) => (
                    <button
                      type="button"
                      key={set.id}
                      onClick={() => go("set", set.id)}
                    >
                      <span className="ua-set-icon">
                        <Folder />
                      </span>
                      <span>
                        <strong>{set.name}</strong>
                        <small>
                          {(set.itemCount ?? set.items.length) === 1 ? "1 skill" : `${set.itemCount ?? set.items.length} skills`} ·{" "}
                          {visibilityLabels[set.visibility]}
                          {set.hidden ? " · Hidden" : ""}
                          {set.role === "owner" && set.updateCount ? ` · ${set.updateCount === 1 ? "1 update" : `${set.updateCount} updates`} ${set.updatePolicy === "auto" ? (set.updateCount === 1 ? "needs a look" : "need a look") : "to review"}` : ""}
                          {set.role !== "owner"
                            ? ` · Shared by ${set.ownerName}`
                            : ""}
                        </small>
                      </span>
                      <ChevronRight />
                    </button>
                  ))}
                  {!sets.length && (
                    <Empty title="Share skills with your team">
                      Make a set, add skills, and invite people. Everyone gets the same version.
                    </Empty>
                  )}
                </div>
              ) : nav.view === "safety" ? (
                <SafetyScan skills={allMine} status={skill => safetyStatus(cloudRows,
                  skill.cloudKey ? [skill.cloudKey] : scanCopyKeys(skill.installed?.sourceSkills ?? []))}
                  ready={myCountReady} available={!!cloud} open={skill => navigate(openSkillNavigation({ ...nav, view: "all", id: "", query: "" }, skill))}
                  copy={copyAgentNote} />
              ) : nav.view === "agents" ? (
                accountPages?.("agents", theme) ?? accountFallback("agents")
              ) : settingsViews.includes(nav.view) ? (
                // One Settings page: the account, its sync, then its connections. The old pages' addresses open it
                // at their section.
                <div className="ua-settings">
                  {[...settingsSections.map(view => ({ key: view as string, label: settingsLabels[view] ?? view,
                      page: accountPages?.(view, theme) ?? (view === "cloud" ? null : accountFallback(view)) })),
                    // Deleting the account is last, apart from everything else.
                    { key: "delete", label: "Delete account", page: supportsView("profile") ? accountDeletion?.(theme) ?? null : null }].map(({ key, label, page }) => {
                    const open = settingsOpen.includes(key);
                    // Closed by default, so the page is a short list; a section loads when it's opened.
                    return page && <section key={key} id={`settings-${key}`} className="ua-settings-section" data-open={open || undefined}>
                      <h2 className="ua-settings-heading"><button type="button" className="ua-settings-toggle" aria-expanded={open}
                        aria-controls={open ? `settings-${key}-body` : undefined}
                        onClick={() => setSettingsOpen(list => open ? list.filter(item => item !== key) : [...list, key])}>
                        <span>{label}{key === "profile" && !open && data.profile.email && <small>{data.profile.email}</small>}</span><ChevronDown aria-hidden="true" />
                      </button></h2>
                      {open && <div id={`settings-${key}-body`} className="ua-settings-body">{page}</div>}
                    </section>;
                  })}
                </div>
              ) : (
                <>
                  {visible.length ||
                  nav.view !== "set" ||
                  !activeSet?.items.length
                    ? origin && nav.show === "origin" && visible.length
                      ? <>
                          {origin.personal.length > 0 && <section className="ua-origin-group"><SectionHeading title="Personal" />{rows(origin.personal)}</section>}
                          {origin.public.length > 0 && <section className="ua-origin-group"><SectionHeading title="Public" />{rows(origin.public)}</section>}
                          {origin.unknown.length > 0 && <section className="ua-origin-group"><SectionHeading title="Unknown" />{rows(origin.unknown)}</section>}
                        </>
                      : creators && visible.length
                        ? creators.map(group => <section key={group.creator ?? (group.unknown ? "\u0000unknown" : "")} className="ua-origin-group">
                            <SectionHeading title={group.creator ? `@${group.creator}` : group.unknown ? "Unknown" : "Personal"} />{rows(group.skills)}</section>)
                        : rows(visible, nav.view === "top")
                    : null}
                  {!management && nav.view === "set" &&
                    activeSet &&
                    activeSet.items
                      .filter(
                        (item) =>
                          !everMine.some((skill) =>
                            skill.installed?.allSkillIds.includes(
                              item.syncedSkillId || "",
                            ),
                          ),
                      )
                      .map((item) => (
                        <div className="ua-account-row" key={item.id}>
                          <FileText />
                          <span>
                            <strong>{item.name}</strong>
                            <small>{item.description}</small>
                          </span>
                          <span>{item.kind}</span>
                        </div>
                      ))}
                </>
              )}
              {publicList && !sourceTrendingPage && (publicStatus.page?.hasMore || publicStatus.moreError) && <div className="ua-catalog-more">
                {publicStatus.moreError && <p className="ua-muted" role="status">{publicStatus.moreError}</p>}
                <button type="button" className="ua-pill" disabled={publicStatus.moreState === "loading"} onClick={event => { if (event.detail < 2) publicStatus.loadMore?.(); }}>
                  {publicStatus.moreState === "loading" && <LoaderCircle className="ua-page-spinner" aria-hidden="true" />}
                  {publicStatus.restartPages ? "Refresh results" : publicStatus.moreError ? "Retry" : publicStatus.moreState === "loading" ? "Loading" : "Load more"}
                </button>
              </div>}
            </div>
          </main>
          {/* Edit: a bar under the scrolling pane, so it stays put while the list scrolls or bounces. */}
          {editing && (
            <div className="ua-bulk" role="toolbar" aria-label="Edit skills" inert={!!selected && expanded}>
              <span>{picked.length} selected</span>
              <button
                type="button"
                className="ua-link"
                onClick={() => setPicked(visible.every(s => picked.includes(s.key)) ? [] : visible.map((s) => s.key))}
              >
                {visible.every(s => picked.includes(s.key)) && picked.length ? "Deselect all" : "Select all"}
              </button>
              {(() => {
                // Sets take installed and saved skills. One Remove: skills on a Mac go through the Mac app,
                // saved-only ones the website removes itself; the pop-up is the same as the panel's trash.
                const chosen = visible.filter(skill => picked.includes(skill.key));
                const forSets = chosen.filter(settable);
                const fromMac = !readOnlyAccount || !!management;
                const installed = fromMac ? chosen.filter(skill => skill.installed) : [];
                const savedOnly = cloud?.remove || additions
                  ? chosen.filter(skill => !skill.installed && (skill.cloudKey || (skill.added && skill.catalogId))) : [];
                const names = [...new Map(installed.flatMap(skill => liveCopiesOf(skill)?.name ?? [])
                  .map(name => [name.trim().toLowerCase(), name] as const)).values()];
                const one = installed.length === 1 && !savedOnly.length ? installed[0] : undefined;
                // In a Set you can change, picks come out of the Set.
                const ownSet = setPage && !!activeSet
                  && (editableSet || (activeSet.isFavorites && activeSet.role === "owner"));
                const inSet = ownSet ? chosen.filter(skill => skill.setItemId) : [];
                return <>
                  {/* New set is inside Add to set's picker. */}
                  <button type="button" className="ua-pill" disabled={!forSets.length || (!!management && !canManage)}
                    onClick={() => addToSet(forSets)}><ListPlus />Add to set</button>
                  {/* In your own Set, removing means out of the Set; uninstalling stays in each skill's panel. */}
                  {ownSet ? <button type="button" className="ua-pill ua-pill-danger" disabled={!inSet.length || !canManage}
                    onClick={() => management!.remove(activeSet!, inSet)}><X />Remove from set</button>
                    : (fromMac || cloud?.remove || additions) && <button type="button" className="ua-pill ua-pill-danger"
                    disabled={!names.length && !savedOnly.length}
                    onClick={() => names.length ? setRemovingFromMac({ names, skill: one, saved: savedOnly }) : setRemoving(savedOnly)}>
                    <Trash2 />Remove
                  </button>}
                </>;
              })()}
              <button type="button" className="ua-pill ua-primary" onClick={() => { setEditing(false); setPicked([]); closeDetail(); }}>Done</button>
            </div>
          )}
        </div>
        {detail && (
          <Dialog.Root
            open={!!selected}
            modal={!wide}
            onOpenChange={(show) => !show && closeDetail()}
          >
            <Dialog.Portal>
              {!wide && <Dialog.Overlay className="ua-detail-overlay" />}
              <Dialog.Content
                className="ua-detail ua-theme"
                data-theme={theme}
                data-expanded={expanded}
                data-rail={rail}
                aria-describedby={undefined}
                onEscapeKeyDown={(event) => {
                  // Escape on an open shield tip closes the tip, not the whole panel.
                  const tip = document.querySelector<HTMLElement>('.ua-detail .ua-scan-tip[data-open="true"]');
                  if (tip) { event.preventDefault(); tip.blur(); }
                }}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  // Radix remounts content when changing between a pane and a modal.
                  if (detailOpen.current) return;
                  const trigger = detailTrigger.current;
                  const target = trigger?.isConnected && trigger.getClientRects().length ? trigger : main.current;
                  target?.focus({ preventScroll: true });
                  detailTrigger.current = null;
                }}
                onInteractOutside={(event) => {
                  if (wide) event.preventDefault();
                }}
              >
                <div className="ua-detail-header">
                <div className="ua-detail-top">
                  <span className="ua-grabber" />
                  <span className="ua-detail-window">
                    {wide && (
                      <IconButton
                        label={expanded ? "Show as side panel" : "Expand to full width"}
                        data-plain
                        onClick={() => setDetailExpanded((value) => !value)}
                      >
                        {expanded ? <Minimize2 /> : <Maximize2 />}
                      </IconButton>
                    )}
                    <Dialog.Close asChild>
                      <IconButton label="Close skill details">
                        <X />
                      </IconButton>
                    </Dialog.Close>
                  </span>
                  {!detailHeadingKnown ? <Dialog.Title>{publicStatus?.detailMissing ? "Skill not found" : "Skill details"}</Dialog.Title> : (
                    <div className="ua-detail-heading">
                      <Avatar
                        src={detail.avatar}
                        name={detail.author || (detailOwn ? data.profile.name || data.profile.handle : detail.name)}
                        size="large"
                      />
                      <div className="ua-detail-heading-copy">
                        {/* The page's main heading: on a skill's own page this is what the page is about. */}
                        <Dialog.Title asChild><h1>{detail.name}</h1></Dialog.Title>
                        <div className="ua-detail-meta">
                          {detail.author ? (
                            <AppLink
                              href={creatorHref(detail.author)}
                              className="ua-link"
                              onActivate={() => go("creator", detail.author)}
                            >
                              @{detail.author}
                            </AppLink>
                          ) : detailOwn ? (
                            // Their own skill: their name, in blue like a creator.
                            <span className="ua-detail-own">{data.profile.handle ? `@${data.profile.handle}` : data.profile.name}</span>
                          ) : detail.catalogId || detail.setItemId ? null : detailGithubOwner ? (
                            // Not in the library, but from GitHub: that repo's owner made it.
                            <a className="ua-link" href={`https://github.com/${encodeURIComponent(detailGithubOwner)}`} target="_blank" rel="noreferrer">
                              @{detailGithubOwner}
                            </a>
                          ) : (
                            // No library skill, no GitHub repo, not theirs: the creator isn't known. They can say it's theirs.
                            <span className="ua-detail-unknown">
                              <span className="ua-muted">Unavailable</span>
                              {detailOwnKey && chooseLibraryMatch && signedIn && (
                                <button type="button" className="ua-link ua-detail-make-mine" disabled={makingMine === detail.key}
                                  onClick={() => void makeMine(detail.key, detailOwnKey)}>Mark as Personal</button>
                              )}
                            </span>
                          )}
                          {detail.stars !== undefined && (
                            <span>
                              <Star />
                              {starCount(detail.stars)}
                            </span>
                          )}
                          {detail.catalogId && detail.treeSha && <ReviewBadge catalogId={detail.catalogId} treeSha={detail.treeSha} />}
                          {!detail.setItemReleaseId && cloudRows.size > 0 && (() => {
                            // On a library skill the words say it's your copy; the library itself isn't scanned yet.
                            const keys = detail.cloudKey ? [detail.cloudKey] : scanCopyKeys(detail.installed?.sourceSkills ?? []);
                            const scannedAt = cleanScan(cloudRows, keys);
                            return scannedAt ? <ScanTip scannedAt={scannedAt} yourCopy={!!detail.catalogId || discovery} /> : null;
                          })()}
                          {detail.githubUrl && (
                            <a
                              className="ua-detail-source"
                              href={detail.githubUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label="View source on GitHub"
                              title="View source on GitHub"
                            >
                              <span className="ua-creator-github-mark" aria-hidden="true" />
                            </a>
                          )}
                          {discovery && signedIn && inMine(detail) && <span className="ua-mine-tag">My skills</span>}
                          {!discovery && canChooseLibraryMatch && potentialMatch(detail) && <span className="ua-match-tag">Potential match</span>}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
                {!panelPending && <>
                <div className="ua-detail-actions" ref={actionsRef}>
                  {/* Where it's installed, in one place; + adds it to the agent that doesn't have it. */}
                  {detailLive && <span className="ua-on-agents">
                    {/* "Installed" plus each agent's logo; agents without a logo keep their name. */}
                    <span className="ua-pill ua-on-agents-label" role="img"
                      aria-label={`Installed on ${displaySourceNames(detailLive.sources).join(", ")}`}
                      title={`Installed on ${displaySourceNames(detailLive.sources).join(", ")}`}>
                      Installed
                      {displaySourceNames(detailLive.sources).map((name, index) => {
                        const kind = agentKind(name);
                        return <span key={name} className="ua-on-agent">
                          {kind === "other" ? name : <span className="ua-agent-logo" data-agent={kind} aria-hidden="true" />}
                          {index < displaySourceNames(detailLive.sources).length - 1 && <span aria-hidden="true">,</span>}
                        </span>;
                      })}
                    </span>
                    {canInstall && missingAgent && <IconButton label="Add to another agent" aria-haspopup="dialog" onClick={() => setInstallOpen(true)}>
                      <Plus />
                    </IconButton>}
                    {/* A personal skill: the Mac app adds the copy it has to the agent that doesn't. */}
                    {localAddAgent && <IconButton label="Add to another agent" title="Add to another agent with the omgskills Mac app"
                      onClick={() => window.location.assign(addAgentLink(detailLive.name))}>
                      <Plus />
                    </IconButton>}
                  </span>}
                  {canInstall && !installedHere && (
                    <button type="button" className="ua-pill ua-primary" aria-haspopup="dialog" onClick={() => setInstallOpen(true)}>
                      Install <Download />
                    </button>
                  )}
                  {/* A synced personal skill no Mac has: the Mac app installs its newest saved version. */}
                  {savedInstall && (
                    <button type="button" className="ua-pill ua-primary" title="Install with the omgskills Mac app"
                      onClick={() => window.location.assign(installSavedLink(detail.name, detail.cloudKey!))}>
                      Install <Download />
                    </button>
                  )}
                  {/* A library skill can join My skills without installing it. Once it's in (added, saved or on a Mac), the trash takes it out.
                      Off a Mac (phones too) it's the main action: My skills reaches any agent through the MCP. */}
                  {addable && (
                    <button type="button" className={onMac ? "ua-pill ua-detail-copy" : "ua-pill ua-primary"} disabled={additions!.pending.includes(detail.catalogId!)}
                      onClick={() => changeMySkills(detail.catalogId!, true)}>
                      Add to My skills
                    </button>
                  )}
                  {/* On a Mac the app installs it, so the terminal command isn't a second button. */}
                  {detail.installCommand && !canInstall ? (
                    <button type="button" className={`ua-pill ua-detail-copy-icon ${onMac || addable ? "ua-detail-copy" : "ua-primary"}`} aria-label="Copy install command" title="Copy install command" onClick={() => void copyInstall(detail)}>
                      <Copy />
                    </button>
                  ) : statusLabel && statusLabel !== kindLabel && <span className="ua-pill">{statusLabel}</span>}
                  <span className="ua-detail-icons">
                  {(!readOnlyAccount || management) && signedIn && (detail.installed || detail.catalogId) && (
                      <IconButton
                        label={
                          isFavorite(data, detail)
                            ? "Remove from favorites"
                            : "Add to favorites"
                        }
                        data-favorite={isFavorite(data, detail)}
                        disabled={!!management && !canManage}
                        onClick={() => management ? management.favorite(detail) : onFavorite(detail)}
                      >
                        <Heart />
                      </IconButton>
                  )}
                  {(!readOnlyAccount || management) && signedIn && (detail.installed || detail.catalogId || settable(detail)) && setFits && (
                      <IconButton
                        label="Add to set"
                        disabled={!!management && !canManage}
                        onClick={() => addToSet([detail])}
                      >
                        <ListPlus />
                      </IconButton>
                  )}
                  {detail.catalogId && !detail.installed?.isLocalOnly && (
                    <IconButton label="Share skill" onClick={() => void share(detail)}>
                      <Share />
                    </IconButton>
                  )}
                  {/* Trash, before the kind icon: one action, named for what it does. On a Mac it deletes there (the Mac app asks first);
                      otherwise it takes the skill out of My skills (after a confirm). A Set's own entry has none. */}
                  {signedIn && (!readOnlyAccount || management) && !detail.setItemKind && (detailLive ? (
                    // On a Mac: choose where in the pop-up; the Mac app then confirms.
                    <IconButton label={`Remove ${detail.name}`} onClick={() => setRemovingFromMac({ names: [detailLive.name], skill: detail })}>
                      <Trash2 />
                    </IconButton>
                  ) : (() => {
                    // Discover shows the library row; remove what My skills has (its synced copy too), as My skills would.
                    const target = discovery && detail.catalogId ? allMine.find(skill => skill.catalogId === detail.catalogId) ?? detail : detail;
                    const adding = !!target.catalogId && !!additions?.pending.includes(target.catalogId);
                    return !target.installed && !adding && (cloud?.remove || additions) && (target.cloudKey || inMySkills(target.catalogId)) && (
                      <IconButton label="Remove from My skills" onClick={() => setRemoving([target])}>
                        <Trash2 />
                      </IconButton>
                    );
                  })())}
                  {/* Personal vs library is a quiet icon at the end: hover or tap shows the words. */}
                  {/* Discover is all library skills, so the library/personal icon says nothing there. */}
                  {!discovery && kindLabel && KindIcon && <KindTip label={kindLabel} icon={KindIcon} />}
                  </span>
                  {!signedIn && (
                    <button type="button" className="ua-pill ua-primary ua-detail-signin" onClick={signIn} data-humblytics="App Sign In">
                      Sign in to manage skills
                    </button>
                  )}
                </div>
                {!onMac && detail.installCommand && (
                  <p className="ua-muted ua-detail-copy-hint">
                    {/* Opens the app's own Developers page (same theme, no page load); a new-tab click still gets the address. */}
                    <a className="ua-link" href="/developers/" onClick={event => {
                      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !supportsView("developers")) return;
                      event.preventDefault(); go("developers");
                    }}>Use with any agent (MCP)</a>
                  </p>
                )}
                {installOpen && selected && signedIn && publicInstallAction && (
                  <Modal title={installedHere ? "Add to another agent" : "Install"} label={`${installedHere ? "Add to another agent" : "Install"}: ${selected.name}`} theme={theme}
                    close={() => { setInstallOpen(false); onInstallCancel?.(); }} className="ua-modal-compact">
                    <div className="ua-install-skill">
                      <Avatar src={selected.avatar} name={selected.author || selected.name} size="large" />
                      <div>
                        <strong>{selected.name}</strong>
                        <div className="ua-detail-meta">
                          {selected.author && <span>@{selected.author}</span>}
                          {selected.stars !== undefined && <span><Star />{starCount(selected.stars)}</span>}
                        </div>
                      </div>
                    </div>
                    {/* Installed as the library skill it is, whichever row it was opened from. */}
                    {publicInstallAction({ ...selected, key: `catalog:${selected.catalogId}` }, !detailPending, macAppSeen(data.devices), macInstallsBoth(data.devices))}
                  </Modal>
                )}
                {management?.notice && <p className="ua-muted" role="status">{management.notice}</p>}
                </>}
                </div>
                <div className="ua-detail-body" role="region" aria-label="Skill content" tabIndex={0}>
                {panelPending ? (
                  <>
                    {publicStatus?.detail === "error" ? <>
                      <p role="status">{publicStatus.detailError}</p>
                      {!publicStatus.detailMissing && <button className="ua-pill" type="button" onClick={publicStatus.retryDetail}>Try again</button>}
                      {/* A skill that left the library can still leave My skills. */}
                      {publicStatus.detailMissing && signedIn && additions && inMySkills(detail?.catalogId) && (
                        <button className="ua-pill" type="button" disabled={additions.pending.includes(detail!.catalogId!)}
                          onClick={() => changeMySkills(detail!.catalogId!, false)}>Remove from My skills</button>
                      )}
                    </> : <div className="ua-detail-skeleton" role="status" aria-label="Loading skill">
                      <span /><span /><span /><span />
                    </div>}
                  </>
                ) : <>
                <div className="ua-description">
                  {(detailSummary && !descriptionOpen ? [detailSummary] : detailParagraphs.length ? detailParagraphs : ["No description available."]).map((paragraph, index) => (
                    <p key={index}><DescriptionParagraph text={paragraph} /></p>
                  ))}
                  {detailSummary && (
                    <button
                      type="button"
                      className="ua-link ua-description-toggle"
                      aria-expanded={descriptionOpen}
                      onClick={() => setDescriptionOpen(open => !open)}
                    >
                      {descriptionOpen ? "Show less" : "Show more"}
                    </button>
                  )}
                </div>
                {detailVersions.length > 1 && (
                  <section className="ua-detail-account">
                    {detailVersions.length > 1 && <div className="ua-detail-versions">
                      <span>{detailVersions.length} versions</span>
                      <strong>{detailVersions.map(sources => sources.join(", ")).join(" · ")}</strong>
                    </div>}
                    {detailVersions.length > 1 && detailLive && (!readOnlyAccount || management) && <button type="button"
                      className="ua-pill ua-detail-match" onClick={() => window.location.assign(matchVersionsLink(detailLive.name))}>
                      <RefreshCw />Make versions match
                    </button>}
                  </section>
                )}
                {detail.setItemReleaseId && detail.setItemScan !== undefined && <SetItemScan key={detail.key} scan={detail.setItemScan} />}
                {detail.setItemViewOnly && <section className="ua-set-scan ua-set-view-only" aria-label="Why it can't be installed">
                  <PackageQuestionMark aria-hidden="true" />
                  <div>
                    <strong>Can't be installed</strong>
                    <p>{viewOnlyText(detail, activeSet?.role)}</p>
                    {detail.setItemSyncedCopyReady && detail.setItemId && activeSet && editableSet && management?.shareSynced
                      && <button type="button" className="ua-pill ua-primary" disabled={!canManage}
                        onClick={() => management.shareSynced!(activeSet, detail.setItemId!)}>Share synced version</button>}
                  </div>
                </section>}
                {detail.installed && chooseLibraryMatch && libraryMatchDetails && (() => {
                  // Any copy still unlinked with several library matches, even when another copy is linked.
                  const match = libraryMatchOf(detail.installed.sourceSkills.filter(copy => !copy.catalogSkillId?.trim()));
                  return match ? <LibraryMatchPicker key={match.matchKey} match={match}
                    current={detail.catalogId ? { catalogId: detail.catalogId, author: detail.author } : undefined}
                    load={libraryMatchDetails} choose={chooseLibraryMatch} chosen={setSuccessNotice} /> : null;
                })()}
                <SkillReadme skill={detail} />
                {detail.setItemReleaseId && sharedSkillMd
                  ? <SharedSkillReadme releaseId={detail.setItemReleaseId} load={sharedSkillMd} />
                  : savedSkillMd && <SavedSkillReadme skill={detail} load={savedSkillMd} syncStatus={cloudRow(detail)?.status} />}
                {detail.publicUrl && (
                  <a className="ua-link" href={detail.publicUrl} target="_blank" rel="noreferrer">
                    View public skill page <ArrowUpRight />
                  </a>
                )}
                {detail.githubUrl && (
                  <details className="ua-detail-section" key={`files:${detail.key}`}>
                    <summary>Files in this skill</summary>
                    <p className="ua-muted">The skill folder holds SKILL.md and any scripts or references it uses.</p>
                    <a className="ua-link" href={detail.githubUrl} target="_blank" rel="noreferrer">
                      Browse the files on GitHub <ArrowUpRight />
                    </a>
                  </details>
                )}
                {detail.installCommand && (
                  <details className="ua-detail-section" key={`how:${detail.key}`}>
                    <summary>How to install</summary>
                    {!onMac && <ol>
                      <li>Add it to My skills to use it in Claude, ChatGPT, Cursor and more through the My skills MCP.</li>
                      <li>Or install it on this computer with the command below.</li>
                    </ol>}
                    <code className="ua-detail-command">{detail.installCommand}</code>
                    <button type="button" className="ua-pill" onClick={() => void copyInstall(detail)}>
                      <Copy />Copy command
                    </button>
                  </details>
                )}
                {detailCollections.length > 0 && (
                  <details className="ua-detail-section" key={`in:${detail.key}`}>
                    <summary>In collections</summary>
                    <div className="ua-set-chips">
                      {detailCollections.map((item) => (
                        <AppLink href={viewHref("collection", item.id)} className="ua-pill" key={item.id} onActivate={() => go("collection", item.id)}>
                          <Folder />{item.name}
                        </AppLink>
                      ))}
                    </div>
                  </details>
                )}
                {otherCreatorSkills.length > 0 && (
                  <details className="ua-detail-section" key={`related:${detail.key}`}>
                    <summary>Related skills</summary>
                    <section className="ua-more">
                      {otherCreatorSkills.map((skill) => (
                        <AppLink href={skillHref(skill)} key={skill.key} onActivate={() => open(skill)}>
                          <Avatar src={skill.avatar} name={skill.author || skill.name} size="small" />
                          <span className="ua-more-copy">
                            <strong>{skill.name}</strong>
                            <small>{skill.description}</small>
                          </span>
                          <ChevronRight />
                        </AppLink>
                      ))}
                    </section>
                  </details>
                )}
                {relatedSkills.length > 0 && (
                  <section className="ua-more">
                    <h3>More from @{detail.author}</h3>
                    {relatedSkills.map((skill) => (
                        <AppLink
                          href={skillHref(skill)}
                          key={skill.key}
                          onActivate={() => open(skill)}
                        >
                          <Avatar src={skill.avatar} name={skill.author || skill.name} size="small" />
                          <span className="ua-more-copy">
                            <strong>{skill.name}</strong>
                            <small>{skill.description}</small>
                          </span>
                          <ChevronRight />
                        </AppLink>
                      ))}
                  </section>
                )}
                {/* The Sets it's in, at the bottom of the panel. */}
                {detail.installed && (!readOnlyAccount || management) && (() => {
                  const sets = data.sets.filter(set => isMember(set, detail.installed!));
                  return sets.length > 0 && <section className="ua-detail-sets">
                    <h3>In sets</h3>
                    <div className="ua-set-chips">
                      {sets.map(set => (
                        <button type="button" className="ua-pill" key={set.id}
                          onClick={() => go(set.isFavorites ? "favorites" : "set", set.id)}>
                          {set.isFavorites ? <Heart /> : <Folder />}
                          {set.name}
                        </button>
                      ))}
                    </div>
                  </section>;
                })()}
                {/* Its sync, last: how it syncs, what the scan found, its versions and its own switch. */}
                {!detail.setItemReleaseId && (cloud && (detail.installed || detail.cloudKey) && cloudRow(detail)
                  ? <SkillSyncSection key={detail.key} row={cloudRow(detail)} keys={savedSkillKeys(detail)} cloud={cloud}
                    installed={!!detail.installed} editable={!readOnlyAccount || !!management}
                    openSettings={settingsSections.includes("cloud") ? () => go("cloud") : undefined}
                    versions={savedVersions && <SavedVersionsList skill={detail}
                      liveName={!readOnlyAccount || management ? detailLive?.name : undefined} load={savedVersions} />} />
                  : savedVersions && <SavedVersionsList skill={detail}
                    liveName={!readOnlyAccount || management ? detailLive?.name : undefined} load={savedVersions} />)}
                {selectedInstallations.some(installation => inventorySummary(installation)) && (
                  <section className="ua-detail-history">
                    <button
                      type="button"
                      className="ua-link"
                      aria-expanded={historyOpen}
                      onClick={() => setHistoryOpen(open => !open)}
                    >
                      {historyOpen ? "Hide history" : "Show history"}
                    </button>
                    {historyOpen && selectedInstallations.map(installation => {
                      const inventory = inventorySummary(installation);
                      return inventory && <div key={installation.id} className="ua-installation">
                        <div><span>Mac / agent</span><strong>{inventory.location}</strong></div>
                        <p>{inventory.report}</p>
                        {inventory.latestReport && <p>{inventory.latestReport}</p>}
                        {installation.installationFolder && <div><span>Folder</span><strong>{installation.installationFolder}</strong></div>}
                      </div>;
                    })}
                  </section>
                )}
                </>}
                </div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        )}
      </div>
      {management?.dialog(theme)}
      {removingFromMac && (() => {
        const { names, skill } = removingFromMac;
        const saved = removingFromMac.saved ?? [];
        const total = names.length + saved.length;
        return <Modal title={total === 1 ? "Remove skill" : `Remove ${total} skills`}
          label={`Remove ${[...names, ...saved.map(s => s.name)].join(", ")}`}
          theme={theme} close={() => setRemovingFromMac(null)} className="ua-modal-compact">
          {total === 1 && <PopupSkill name={names[0]} skill={skill} />}
          {/* Away from a Mac (a phone, another computer) there's no app to open: say why, and where to do it. */}
          {!onMac ? <>
            <p className="ua-muted">For your safety, skills can't be removed from your Mac remotely. Open omgskills on your Mac to remove {saved.length ? `the ${names.length} on your Mac` : names.length === 1 ? "it" : "them"}.</p>
            {!saved.length && <div className="ua-modal-choices">
              <button type="button" className="ua-pill ua-modal-action" onClick={() => setRemovingFromMac(null)}>OK</button>
            </div>}
          </> : names.length > maxRemoveFromMac ? <>
            {/* Too many for one Mac link: say so, and still let the saved ones go below. */}
            <p className="ua-muted">Your Mac app removes up to {maxRemoveFromMac} skills at a time. Select fewer to remove them from this device.</p>
            {!saved.length && <div className="ua-modal-choices">
              <button type="button" className="ua-pill ua-modal-action" onClick={() => setRemovingFromMac(null)}>OK</button>
            </div>}
          </> : <>
          <p className="ua-muted">{saved.length ? `Remove the ${names.length} on this device from:` : "Remove from:"}</p>
          <div className="ua-modal-choices">
            <button type="button" className="ua-pill ua-modal-action" onClick={() => removeFromMac(names, "mac")}>
              This device</button>
            <button type="button" className="ua-pill ua-pill-danger ua-modal-action" onClick={() => removeFromMac(names, "everywhere")}>
              This device and My skills</button>
          </div>
          <p className="ua-muted ua-modal-note">Please confirm on your Mac app</p>
          </>}
          {/* Saved skills picked with them: the website removes those itself, with their own button and warning. */}
          {saved.length > 0 && <>
            <div className="ua-modal-choices">
              <button type="button" className="ua-pill ua-pill-danger ua-modal-action"
                onClick={() => { setRemovingFromMac(old => old && { ...old, saved: [] }); void removeSaved(saved); }}>
                Remove the {saved.length} not on a Mac from My skills</button>
            </div>
            <p className="ua-muted ua-modal-note">{removeWarning(saved)}</p>
          </>}
        </Modal>;
      })()}
      {/* Not on any Mac: the website removes it itself, so it works from a phone too. Same look as the other pop-ups. */}
      {removing && (
        <Modal title={removing.length === 1 ? "Remove skill" : `Remove ${removing.length} skills`}
          label={`Remove ${removing.map(skill => skill.name).join(", ")}`}
          theme={theme} close={() => setRemoving(null)} className="ua-modal-compact">
          {removing.length === 1 && <PopupSkill name={removing[0].name} skill={removing[0]} />}
          <div className="ua-modal-choices">
            <button type="button" className="ua-pill ua-pill-danger ua-modal-action" onClick={() => void removeSaved(removing)}>
              Remove from My skills</button>
          </div>
          <p className="ua-muted ua-modal-note">{removeWarning(removing)}</p>
        </Modal>
      )}
      {!readOnlyAccount && dialog === "new-set" && (
        <Modal title="New set" theme={theme} close={() => setDialog(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!setName.trim()) return;
              onCreateSet(setName.trim(), actionSkills);
              setDialog(null);
              setNotice("Sample set created");
            }}
          >
            <label>
              Set name
              <input
                autoFocus
                value={setName}
                maxLength={100}
                onChange={(event) => setSetName(event.target.value)}
                placeholder="e.g. My next project"
                required
              />
            </label>
            <p className="ua-muted">
              Only me · {actionSkills.length} selected {actionSkills.length === 1 ? "skill" : "skills"}
            </p>
            <button
              type="submit"
              className="ua-pill ua-primary"
              disabled={!setName.trim()}
            >
              Create set
            </button>
          </form>
        </Modal>
      )}
      {!readOnlyAccount && dialog === "membership" && (
        <Modal title="Add to set" theme={theme} close={() => setDialog(null)}>
          <div className="ua-membership">
            {sets
              .filter((set) => set.role === "owner")
              .map((set) => {
                const checked =
                  actionSkills.length > 0 &&
                  actionSkills.every(
                    (skill) =>
                      skill.installed && isMember(set, skill.installed),
                  );
                return (
                  <label key={set.id}>
                    <Folder />
                    <span>
                      {set.name}
                      <small>{visibilityLabels[set.visibility]}</small>
                    </span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) =>
                        onMembership(set.id, actionSkills, event.target.checked)
                      }
                    />
                  </label>
                );
              })}
          </div>
          <button
            type="button"
            className="ua-link"
            onClick={() => newSet(actionSkills)}
          >
            <Plus />
            New set
          </button>
          <button
            type="button"
            className="ua-pill ua-primary"
            onClick={() => setDialog(null)}
          >
            Done
          </button>
        </Modal>
      )}
      {findByGithubLink && additions && dialog === "add-skill" && (
        <Modal title="Add skill" theme={theme} close={() => setDialog(null)}>
          <AddSkillForm additions={{ ...additions, findByGithubLink }} initialLink={addSkillLink} notify={setNotice} />
        </Modal>
      )}
      {!onSignIn && dialog === "signin" && (
        <Modal
          title="Sign in to omgskills"
          theme={theme}
          close={() => setDialog(null)}
        >
          <p>
            Local preview only. No account or authentication request will be
            created.
          </p>
          <button
            type="button"
            className="ua-pill ua-primary"
            onClick={() => {
              onSession(true);
              setDialog(null);
            }}
          >
            Use sample account
          </button>
        </Modal>
      )}
      {successNotice && (
        <div className="ua-toast ua-toast-success" role="status">
          <Check aria-hidden="true" /> {successNotice}
        </div>
      )}
      {deletedNotice && (
        <div className="ua-toast ua-toast-danger" role="status">
          <Trash2 aria-hidden="true" /> {deletedNotice}
        </div>
      )}
      {management?.toast && (
        <div key={management.toast.id} className="ua-toast ua-toast-success" role="status">
          <Check aria-hidden="true" /> {management.toast.text}
        </div>
      )}
      {notice && (
        <div className="ua-toast" role="status">
          {notice}
        </div>
      )}
    </div>
  );
}
