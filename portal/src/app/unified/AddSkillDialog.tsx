import { useEffect, useRef, useState } from "react";
import { BadgeCheck, Check, KeyRound, LibraryBig, Plus, Star } from "lucide-react";
import { PortalApiError } from "../../api-error";
import { formatBytes, labelText, type CloudLabel } from "../../cloud-save/cloud-save";
import { pickedFolder, uploadProblem, type GithubLinkSkills, type GithubSkillPreview, type MySkillAdditions, type PickedFolder,
  type SkillTrust } from "../my-skills-additions";
import { Avatar } from "./Avatar";

/** A skill that isn't in the library: read from GitHub, or why it can't be added. */
type GithubResult = { state: "preview"; preview: GithubSkillPreview; adding?: boolean; error?: string } | { state: "error"; message: string }
  | { state: "added"; name: string };
/** A skill uploaded from this computer: being read, then shown like a GitHub skill. */
type Upload = { folder: PickedFolder; result: { state: "loading" } | GithubResult };
type Found = { link: string } & ({ state: "loading" } | { state: "error"; message: string }
  | ({ state: "ready"; github?: GithubResult } & GithubLinkSkills));

/** The server's GitHub skill messages are written to be shown; a failed request without one gets a plain retry line. */
const reason = (error: unknown, fallback: string) =>
  error instanceof PortalApiError && !error.message.startsWith("Request failed") ? error.message : fallback;

/**
 * "Add skill": paste a GitHub link (repo, folder or SKILL.md) and add the skills it points at to My skills,
 * or upload a skill's folder from this computer (checked and shown the same way as one from GitHub).
 * Library skills are added as library skills. Any other GitHub skill is shown first (files, warnings, SKILL.md),
 * then saved as it is now, like a skill synced from a Mac; when it can't be, the reason is shown.
 */
export function AddSkillForm({ additions, initialLink = "", notify }: {
  additions: MySkillAdditions & Required<Pick<MySkillAdditions, "findByGithubLink">>;
  initialLink?: string;
  notify: (message: string) => void;
}) {
  const [link, setLink] = useState(initialLink);
  const [found, setFound] = useState<Found | null>(null);
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const loading = found?.state === "loading";
  // Once skills are found for this link, adding is the only next step; Find comes back when the link changes,
  // and stays after a failed read so it can be tried again.
  const shown = found?.state === "ready" && found.link.trim() === link.trim()
    && (found.github ? found.github.state !== "error" : found.skills.length > 0);
  // The Find button is gone while a link is read; if it had focus, focus returns to the link field after.
  const refocus = useRef(false);
  useEffect(() => {
    if (loading || !refocus.current) return;
    refocus.current = false;
    if (!(document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLButtonElement)) input.current?.focus();
  }, [loading]);
  const [upload, setUpload] = useState<Upload | null>(null);
  // Its own one-at-a-time lock: an upload still saving never blocks adding a GitHub skill.
  const addingUpload = useRef(false);
  const uploadRequest = useRef<AbortController | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const uploadLoading = upload?.result.state === "loading";
  const choose = (list: FileList | null) => {
    if (!list?.length || !additions.previewUpload) return;
    const folder = pickedFolder(list);
    // One source at a time: a link being read stops, and its results go.
    request.current?.abort();
    setFound(null);
    uploadRequest.current?.abort();
    const problem = uploadProblem(folder);
    if (problem) { setUpload({ folder, result: { state: "error", message: problem } }); return; }
    const controller = new AbortController();
    uploadRequest.current = controller;
    setUpload({ folder, result: { state: "loading" } });
    additions.previewUpload(folder, controller.signal).then(
      preview => { if (!controller.signal.aborted) setUpload({ folder, result: { state: "preview", preview } }); },
      error => { if (!controller.signal.aborted) setUpload({ folder, result: { state: "error",
        message: reason(error, "The folder couldn't be checked. Try again.") } }); });
  };
  const addUploaded = (preview: GithubSkillPreview, confirmedSecrets: string[]) => {
    if (!additions.addUpload || !upload || addingUpload.current) return;
    addingUpload.current = true;
    const { folder } = upload;
    const set = (result: GithubResult) => setUpload(old => old?.folder === folder ? { folder, result } : old);
    set({ state: "preview", preview, adding: true });
    additions.addUpload(folder, confirmedSecrets).then(saved => {
      set({ state: "added", name: saved.name });
      notify(`Added ${saved.name} to My skills`);
    }, error => set({ state: "preview", preview, error: reason(error, "The skill couldn't be added. Try again.") }))
      .finally(() => { addingUpload.current = false; });
  };
  useEffect(() => () => uploadRequest.current?.abort(), []);
  const find = (value: string) => {
    uploadRequest.current?.abort();
    setUpload(null);
    refocus.current = document.activeElement instanceof HTMLButtonElement && document.activeElement.type === "submit";
    request.current?.abort();
    if (!value.trim()) { setFound(null); return; }
    const controller = new AbortController();
    request.current = controller;
    setFound({ link: value, state: "loading" });
    void (async () => {
      let result: GithubLinkSkills;
      try {
        result = await additions.findByGithubLink(value, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) setFound({ link: value, state: "error", message: error instanceof PortalApiError && error.status === 400
          ? error.message : "The library couldn't be checked. Try again." });
        return;
      }
      let github: GithubResult | undefined;
      if (!result.skills.length && additions.previewGithubSkill) {
        try {
          github = { state: "preview", preview: await additions.previewGithubSkill(value, controller.signal) };
        } catch (error) {
          github = { state: "error", message: reason(error, "GitHub couldn't be checked. Try again.") };
        }
      }
      if (!controller.signal.aborted) setFound({ link: value, state: "ready", ...result, github });
    })();
  };
  // A link pasted in search arrives already filled in.
  useEffect(() => { if (initialLink) find(initialLink); return () => request.current?.abort(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const added = (id: string) => additions.skills.some(skill => skill.catalogId === id);
  // An add's result belongs to the link it was made from; a search for another link meanwhile keeps its own results.
  const setGithub = (forLink: string, github: GithubResult) =>
    setFound(old => old?.state === "ready" && old.link === forLink ? { ...old, github } : old);
  // One add at a time: a double click sends one request.
  const adding = useRef(false);
  const addFromGithub = (preview: GithubSkillPreview, confirmedSecrets: string[]) => {
    if (!additions.addGithubSkill || found?.state !== "ready" || adding.current) return;
    adding.current = true;
    const forLink = found.link;
    setGithub(forLink, { state: "preview", preview, adding: true });
    additions.addGithubSkill(preview, confirmedSecrets).then(saved => {
      setGithub(forLink, { state: "added", name: saved.name });
      notify(`Added ${saved.name} to My skills`);
    }, error => setGithub(forLink, { state: "preview", preview, error: reason(error, "The skill couldn't be added. Try again.") }))
      .finally(() => { adding.current = false; });
  };
  return <div className="ua-add-skill">
    {/* Enter submits a form with no button too, so a read in progress is never restarted from here. */}
    <form onSubmit={event => { event.preventDefault(); if (!loading) find(link); }}>
      <label>
        GitHub link
        <input ref={input} autoFocus type="text" inputMode="url" autoComplete="off" spellCheck={false} value={link} maxLength={500} required
          placeholder="https://github.com/owner/repo" onChange={event => setLink(event.target.value)} />
      </label>
      <p className="ua-muted">A repo, a folder or a SKILL.md.</p>
      {/* While a link is read the button gives way to a spinner. The status stays mounted so its text is announced. */}
      <div className="ua-add-skill-loading" role="status" hidden={!loading}>
        {loading && <><span className="ua-loader" aria-hidden="true" />Inspecting &amp; verifying skill…</>}
      </div>
      {!loading && !shown && <button type="submit" className="ua-pill ua-primary" disabled={!link.trim()}>Find skills</button>}
    </form>
    {/* Results belong to the link they were found for; editing the link hides them until Find runs again. */}
    {found && found.state !== "loading" && found.link.trim() === link.trim() && <div role="status" aria-live="polite">
      {found.state === "error" ? <p className="ua-add-skill-note">{found.message}</p>
        : found.github ? <GithubSkill result={found.github} onAdd={addFromGithub} />
        : !found.skills.length ? <p className="ua-add-skill-note">No skills at that link.</p>
        : <ul className="ua-add-skill-list" aria-label="Skills at this link">
          {found.skills.map(skill => {
            const name = skill.name || skill.catalogId.split(":").at(-1) || skill.catalogId;
            const inMySkills = added(skill.catalogId);
            return <li key={skill.catalogId}>
              <Avatar src={skill.author ? `https://github.com/${encodeURIComponent(skill.author)}.png?size=80` : undefined} name={skill.author || name} />
              <span className="ua-add-skill-text">
                <strong>{name}</strong>
                {skill.description && <small>{skill.description}</small>}
              </span>
              {inMySkills ? <span className="ua-pill"><Check aria-hidden="true" />In My skills</span>
                : <button type="button" className="ua-pill" aria-label={`Add ${name} to My skills`}
                  disabled={additions.pending.includes(skill.catalogId)}
                  onClick={() => void additions.add(skill.catalogId, { name: skill.name, description: skill.description,
                    author: skill.author, githubUrl: skill.githubUrl }).then(() => notify(`Added ${name} to My skills`),
                    error => notify(error instanceof PortalApiError && [404, 409].includes(error.status) ? error.message
                      : "Couldn't update My skills. Try again."))}>
                  Add <Plus aria-hidden="true" />
                </button>}
            </li>;
          })}
        </ul>}
      {found.state === "ready" && found.more && <p className="ua-muted">Showing the first {found.skills.length}. Paste a folder link to see the rest.</p>}
    </div>}
    {additions.previewUpload && <div className="ua-add-skill-upload">
      <p className="ua-muted">Or upload a skill from this computer.</p>
      {/* A folder picker where the browser has one; files one by one everywhere (phones can't pick folders). */}
      <input ref={folderInput} type="file" hidden multiple {...{ webkitdirectory: "" }}
        onChange={event => { choose(event.target.files); event.target.value = ""; }} />
      <input ref={filesInput} type="file" hidden multiple
        onChange={event => { choose(event.target.files); event.target.value = ""; }} />
      {uploadLoading
        ? <div className="ua-add-skill-loading" role="status"><span className="ua-loader" aria-hidden="true" />Inspecting &amp; verifying skill…</div>
        // Always there, so a wrong folder (or one changed since it was picked) can be picked again.
        : <div className="ua-add-skill-upload-buttons">
          <button type="button" className="ua-pill" onClick={() => folderInput.current?.click()}>{upload ? "Choose another folder" : "Choose a folder"}</button>
          <button type="button" className="ua-pill" onClick={() => filesInput.current?.click()}>{upload ? "Choose other files" : "Choose files"}</button>
        </div>}
      {upload && upload.result.state !== "loading" && <div role="status" aria-live="polite">
        <GithubSkill result={upload.result} onAdd={addUploaded} uploaded={upload.folder.name || "your files"} />
      </div>}
    </div>}
  </div>;
}

/** Where the skill is from, as far as we know it: extra confidence beside the check, never in place of it. */
function TrustLines({ trust }: { trust?: SkillTrust }) {
  const creator = trust?.creator;
  const library = trust?.library;
  if (!creator && !library) return null;
  const skillLink = library && (library.url
    ? <a href={library.url} target="_blank" rel="noreferrer">{library.name}</a> : <strong>{library.name}</strong>);
  return <ul className="ua-github-skill-trust" aria-label="Where it's from">
    {creator && <li>{creator.kind === "official" ? <BadgeCheck aria-hidden="true" /> : <Star aria-hidden="true" />}
      <span>{creator.kind === "official"
        ? <>Official: from <strong>@{creator.handle}</strong>, the company's own GitHub account.</>
        : <>From <strong>@{creator.handle}</strong>, a featured creator.</>}</span></li>}
    {library && <li><LibraryBig aria-hidden="true" />
      <span>{library.sameFiles
        ? <>Same files as {skillLink} by {library.author} in the library.
          {library.review === "no_issues" ? " Our AI review of these files found no issues."
            : library.review === "under_review" ? " Our AI review of these files is still under way." : ""}</>
        : <>Same instructions as {skillLink} by {library.author} in the library; its other files differ.</>}</span></li>}
  </ul>;
}

/**
 * Files that look like they hold a key or password, with their lines. Added only once the person ticks that
 * they checked them: the trust lines above can make that easier, but never do it for them.
 */
function SecretCheck({ preview, checked, onChecked }: { preview: GithubSkillPreview; checked: boolean; onChecked: (value: boolean) => void }) {
  const secrets = preview.secrets ?? [];
  const hidden = (preview.secretFileCount ?? secrets.length) - secrets.length;
  return <div className="ua-github-skill-secrets" role="group" aria-labelledby="ua-github-skill-secrets-title">
    <p id="ua-github-skill-secrets-title"><KeyRound aria-hidden="true" /><strong>Looks like a key or password</strong></p>
    <p className="ua-muted">Check {secrets.length === 1 && secrets[0].findingCount === 1 ? "this line" : "these lines"}.
      If it's only an example, you can still add it. A real key would be saved in My skills and go to anyone you share the skill with.</p>
    <ul>
      {secrets.map(file => <li key={file.blobSha + file.path}>
        {file.findings.map(finding => <div key={finding.line}>
          <span><code>{file.path}</code>, line {finding.line} · {finding.kind}</span>
          {finding.text && <pre>{finding.text}</pre>}
        </div>)}
        {file.findingCount > file.findings.length && <span className="ua-muted">and {file.findingCount - file.findings.length} more in this file</span>}
      </li>)}
      {hidden > 0 && <li className="ua-muted">and {hidden} more file{hidden === 1 ? "" : "s"}</li>}
    </ul>
    <label className="ua-github-skill-confirm">
      <input type="checkbox" checked={checked} onChange={event => onChecked(event.target.checked)} />
      I checked {secrets.length === 1 && secrets[0].findingCount === 1 ? "it" : "them"}. It's safe to add.
    </label>
  </div>;
}

/** A GitHub skill that isn't in the library, shown before it is added (its files come from someone else). */
function GithubSkill({ result, onAdd, uploaded }: {
  result: GithubResult; onAdd: (preview: GithubSkillPreview, confirmedSecrets: string[]) => void;
  /** For a skill uploaded from this computer: the folder it came from. */
  uploaded?: string;
}) {
  const [checked, setChecked] = useState(false);
  const previewed = result.state === "preview" ? result.preview : null;
  // A new preview (another link, another folder) is checked afresh.
  useEffect(() => setChecked(false), [previewed]);
  if (result.state === "error") return <p className="ua-add-skill-note"><strong>Can't add this skill.</strong> {result.message}</p>;
  if (result.state === "added") return <p className="ua-add-skill-note"><Check aria-hidden="true" /> Added {result.name} to My skills.
    Open it there to install it on a Mac.</p>;
  const { preview } = result;
  const where = uploaded !== undefined ? `this computer (${uploaded})` : `github.com/${preview.repo}${preview.folder ? `/${preview.folder}` : ""}`;
  const owner = uploaded !== undefined ? "" : preview.repo.split("/")[0] ?? "";
  const held = (preview.secrets?.length ?? 0) > 0;
  return <div className="ua-github-skill">
    <div className="ua-github-skill-head">
      <Avatar src={owner ? `https://github.com/${encodeURIComponent(owner)}.png?size=80` : undefined} name={owner || preview.name} />
      <span className="ua-add-skill-text">
        <strong>{preview.name}</strong>
        {preview.description && <small>{preview.description}</small>}
      </span>
    </div>
    <p className="ua-muted">{uploaded === undefined && !preview.trust?.library && "Not in the library. "}From {where} · {preview.fileCount} file{preview.fileCount === 1 ? "" : "s"},{" "}
      {formatBytes(preview.totalBytes)}. Added as it is now; it won't update by itself.</p>
    <TrustLines trust={preview.trust} />
    {preview.labels.length > 0 && <ul className="ua-github-skill-labels" aria-label="Check before adding">
      {preview.labels.map(label => <li key={label}>{labelText[label as CloudLabel] ?? label}</li>)}
    </ul>}
    <details>
      <summary>Read SKILL.md</summary>
      <pre>{preview.skillMd}{preview.skillMdTruncated ? "\n…" : ""}</pre>
    </details>
    {preview.fileCount > 1 && <details>
      <summary>Files</summary>
      <ul className="ua-github-skill-files">
        {preview.files.map(file => <li key={file.path}>{file.path} <span className="ua-muted">{formatBytes(file.bytes)}</span></li>)}
        {preview.fileCount > preview.files.length && <li className="ua-muted">and {preview.fileCount - preview.files.length} more</li>}
      </ul>
    </details>}
    {preview.blocker ? <p className="ua-add-skill-note"><strong>Can't add this skill.</strong> {preview.blocker}</p>
      : <>
        {held && <SecretCheck preview={preview} checked={checked} onChecked={setChecked} />}
        {result.error && <p className="ua-add-skill-note"><strong>Not added.</strong> {result.error}</p>}
        <button type="button" className="ua-pill ua-primary" disabled={result.adding || (held && !checked)}
          onClick={() => onAdd(preview, held && checked ? (preview.secrets ?? []).map(file => file.blobSha) : [])}>
          {result.adding ? "Adding…" : "Add to My skills"}
        </button>
      </>}
  </div>;
}
