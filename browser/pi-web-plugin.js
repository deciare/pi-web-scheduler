/**
 * Browser half: the Automations dashboard.
 *
 * One application panel listing every configured task with its schedule, its
 * last run and its next run, and four controls: run now, enable/disable, edit
 * the definition file, delete (which moves it to `.state/archive`).
 *
 * Every read and every mutation goes through `peer.request` to the package's
 * server half (`src/peer.js`), which edits the definition files directly — the
 * panel stores nothing, so there is no second authority to drift from the
 * files. The panel is plain DOM: the host supplies its template tag for the
 * contribution, and the shared UI stylesheet is registered on the shadow root
 * with `stylesheet-integration`, so buttons and rows look like the host's own.
 *
 * No bundler and no dependencies: the module is loaded as served. The helper
 * functions at the bottom are exported for node tests; nothing at module scope
 * touches a browser global, so the file can be imported outside a browser.
 */

const stylesCapability = {
  pluginId: "pi-web",
  id: "stylesheet-integration",
  version: 1,
  parse(value) {
    if (
      typeof value !== "object" || value === null ||
      typeof value.registerRoot !== "function" ||
      typeof value.subscribe !== "function" ||
      typeof value.createController !== "function"
    ) throw new Error("Stylesheet integration capability v1 is unavailable");
    return value;
  },
};

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** One line describing the schedule as the front matter spelled it. */
export function scheduleLabel(schedule) {
  if (schedule === null || typeof schedule !== "object") return "—";
  if (schedule.kind === "once") return `once at ${schedule.at ?? "?"}`;
  return `cron ${schedule.expression ?? "?"}`;
}

export function nextLabel(next) {
  if (next === null || typeof next !== "object") return "—";
  const suffix = next.status === "overdue" ? " (overdue)" : "";
  return `${next.local ?? "?"}${suffix}`;
}

export function lastLabel(last) {
  if (last === null || typeof last !== "object") return "never";
  const stamp = last.at ?? "?";
  const status = last.status ?? "?";
  const trigger = last.trigger === "scheduled" || last.trigger === undefined ? "" : ` (${last.trigger})`;
  const note = typeof last.note === "string" && last.note !== "" ? ` — ${last.note}` : "";
  return `${status}${trigger} · ${stamp}${note}`;
}

const PANEL_STYLES = `
  :host { display: block; height: 100%; min-height: 0; overflow-y: auto; color: var(--pi-text); background: var(--pi-bg); font-size: 13px; }
  .panel { padding: 14px 16px 24px; max-width: 980px; margin: 0 auto; }
  .panel-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
  .panel-header h2 { margin: 0 0 2px; font-size: 15px; font-weight: 600; }
  .meta { margin: 0; color: var(--pi-muted); font-size: 12px; }
  .notice { margin: 8px 0; padding: 7px 10px; border: 1px solid var(--pi-border-muted); border-radius: 8px; color: var(--pi-text); background: var(--pi-surface); }
  .error { margin: 8px 0; padding: 7px 10px; border: 1px solid var(--pi-danger, #b3261e); border-radius: 8px; color: var(--pi-danger, #b3261e); background: color-mix(in srgb, var(--pi-danger, #b3261e) 10%, transparent); }
  .error-list { margin: 8px 0; padding: 8px 10px 8px 26px; border: 1px solid var(--pi-danger, #b3261e); border-radius: 8px; color: var(--pi-danger, #b3261e); }
  .empty { color: var(--pi-muted); padding: 20px 0; }
  .automation { border: 1px solid var(--pi-border-muted); border-radius: 10px; padding: 10px 12px; margin: 0 0 8px; background: var(--pi-surface); }
  .automation.is-disabled { opacity: 0.72; }
  .row-main { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .identity { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
  .identity strong { font-weight: 600; }
  .slug { color: var(--pi-muted); font: 12px var(--pi-mono, ui-monospace, monospace); }
  .pill { font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--pi-border); color: var(--pi-muted); }
  .pill.off { color: var(--pi-muted); }
  .pill.warn { color: var(--pi-accent); border-color: var(--pi-accent-border, var(--pi-accent)); }
  .controls { display: flex; gap: 2px; flex-wrap: wrap; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 4px 16px; margin: 8px 0 0; }
  .facts div { display: flex; gap: 6px; min-width: 0; }
  .facts dt { color: var(--pi-muted); flex: 0 0 auto; }
  .facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  dialog.dialog { border: 1px solid var(--pi-border-muted); border-radius: 12px; background: var(--pi-bg-overlay, var(--pi-surface)); color: var(--pi-text); padding: 14px 16px; width: min(760px, calc(100vw - 32px)); max-height: calc(100vh - 64px); }
  dialog.dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  dialog.dialog h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
  dialog.dialog p { margin: 0 0 10px; }
  .draft { box-sizing: border-box; width: 100%; min-height: 46vh; resize: vertical; border: 1px solid var(--pi-border); border-radius: 6px; background: var(--pi-bg); color: var(--pi-text); padding: 10px 12px; font: 13px/1.5 var(--pi-mono, ui-monospace, monospace); }
  .draft:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: 1px; }
  .dialog-footer { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
  .dialog-note { color: var(--pi-muted); font-size: 12px; }
  .path { font: 12px var(--pi-mono, ui-monospace, monospace); overflow-wrap: anywhere; }
`;

/**
 * Define the custom element once per page. The element is created by the
 * host's template, so `context` arrives as a property assignment.
 */
function definePanel() {
  if (typeof customElements === "undefined" || customElements.get("pi-web-scheduler-panel") !== undefined) return;

  class SchedulerPanel extends HTMLElement {
    #root = this.attachShadow({ mode: "closed" });
    #context;
    #peer;
    #machineId;
    #controller;
    #releaseStyles;
    #loadEpoch = 0;
    #data;
    #loading = false;
    #error;
    #notice;
    #busy = new Set();
    #editing;
    #confirmDelete;

    constructor() {
      super();
      this.#root.addEventListener("click", (event) => { void this.#onClick(event); });
      this.#root.addEventListener("cancel", (event) => {
        event.preventDefault();
        if (this.#editing !== undefined) { this.#editing = undefined; this.#render(); }
        else if (this.#confirmDelete !== undefined) { this.#confirmDelete = undefined; this.#render(); }
      }, true);
    }

    set context(value) {
      this.#context = value;
      this.#sync();
    }

    get context() {
      return this.#context;
    }

    connectedCallback() {
      this.#releaseStyles?.();
      this.#releaseStyles = panelStyles()?.registerRoot(this.#root, { sharedUi: true });
      this.#sync();
    }

    disconnectedCallback() {
      this.#controller?.abort();
      this.#controller = undefined;
      this.#releaseStyles?.();
      this.#releaseStyles = undefined;
    }

    #sync() {
      const context = this.#context;
      if (context === undefined || !this.isConnected) return;
      const machineId = context.machine?.id ?? "";
      if (machineId === this.#machineId && this.#loading === false && (this.#data !== undefined || this.#error !== undefined)) {
        this.#render();
        return;
      }
      this.#machineId = machineId;
      this.#controller?.abort();
      this.#controller = new AbortController();
      this.#peer = undefined;
      this.#data = undefined;
      this.#error = undefined;
      this.#notice = undefined;
      try {
        const backend = context.backend;
        if (backend === undefined) throw new Error("This PI WEB host did not supply a plugin backend; update PI WEB and restart its session daemon.");
        this.#peer = backend.forScope({ kind: "machine" });
      } catch (error) {
        this.#error = error instanceof Error ? error.message : String(error);
        this.#render();
        return;
      }
      void this.#load();
    }

    async #call(operation, input) {
      if (this.#peer === undefined) return { ok: false, error: { message: "No scheduler backend" } };
      try {
        const raw = await this.#peer.request(operation, input, this.#controller === undefined ? undefined : { signal: this.#controller.signal });
        if (raw === null || typeof raw !== "object" || typeof raw.ok !== "boolean") {
          return { ok: false, error: { message: "Malformed reply from the scheduler" } };
        }
        if (raw.ok === true) return { ok: true, data: raw.data };
        const message = raw.error !== null && typeof raw.error === "object" && typeof raw.error.message === "string"
          ? raw.error.message
          : "Scheduler request failed";
        return { ok: false, error: { message } };
      } catch (error) {
        return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    }

    async #load() {
      const epoch = ++this.#loadEpoch;
      this.#loading = true;
      this.#render();
      const result = await this.#call("automations.list", {});
      if (epoch !== this.#loadEpoch) return;
      this.#loading = false;
      if (result.ok === true) {
        this.#data = result.data;
        this.#error = undefined;
      } else {
        this.#error = result.error.message;
      }
      this.#render();
    }

    #find(slug) {
      const list = this.#data && Array.isArray(this.#data.automations) ? this.#data.automations : [];
      return list.find((item) => item.slug === slug);
    }

    async #onClick(event) {
      const path = event.composedPath();
      const button = path.find((node) => node instanceof HTMLElement && node.dataset !== undefined && typeof node.dataset.action === "string");
      if (button === undefined || button.disabled === true) return;
      const action = button.dataset.action;
      const slug = button.dataset.slug;

      if (action === "refresh") {
        await this.#load();
        return;
      }
      if (action === "cancel-edit") {
        this.#editing = undefined;
        this.#render();
        return;
      }
      if (action === "cancel-delete") {
        this.#confirmDelete = undefined;
        this.#render();
        return;
      }
      if (action === "save-edit") {
        await this.#saveEdit();
        return;
      }
      if (action === "confirm-delete") {
        await this.#deleteConfirmed();
        return;
      }

      const automation = this.#find(slug);
      if (automation === undefined) return;

      if (action === "run") {
        if (this.#busy.has(slug)) return;
        this.#busy.add(slug);
        this.#notice = undefined;
        this.#render();
        const result = await this.#call("automations.run", { slug });
        this.#busy.delete(slug);
        await this.#load();
        if (result.ok === true) this.#notice = `Queued ${automation.name} — the next tick picks it up.`;
        else this.#error = result.error.message;
        this.#render();
        return;
      }
      if (action === "toggle") {
        if (this.#busy.has(slug)) return;
        this.#busy.add(slug);
        this.#notice = undefined;
        this.#render();
        const result = await this.#call("automations.enabled", { slug, enabled: !automation.enabled });
        this.#busy.delete(slug);
        await this.#load();
        if (result.ok === true) this.#notice = `${automation.enabled ? "Disabled" : "Enabled"} ${automation.name}.`;
        else this.#error = result.error.message;
        this.#render();
        return;
      }
      if (action === "edit") {
        if (this.#busy.has(slug)) return;
        this.#busy.add(slug);
        this.#render();
        const result = await this.#call("automations.read", { slug });
        this.#busy.delete(slug);
        if (result.ok === true) {
          this.#editing = { slug, name: automation.name, text: result.data.text, error: undefined, saving: false };
        } else {
          this.#error = result.error.message;
        }
        this.#render();
        return;
      }
      if (action === "delete") {
        this.#confirmDelete = { slug, name: automation.name, busy: false, error: undefined };
        this.#render();
      }
    }

    async #saveEdit() {
      const editing = this.#editing;
      if (editing === undefined || editing.saving === true) return;
      const textarea = this.#root.querySelector("textarea.draft");
      const text = textarea instanceof HTMLTextAreaElement ? textarea.value : editing.text;
      this.#editing = { ...editing, text, saving: true, error: undefined };
      this.#render();
      const result = await this.#call("automations.write", { slug: editing.slug, text });
      if (result.ok === true) {
        this.#editing = undefined;
        await this.#load();
        this.#notice = `Saved ${editing.name}.`;
        this.#render();
      } else {
        this.#editing = { ...editing, text, saving: false, error: result.error.message };
        this.#render();
      }
    }

    async #deleteConfirmed() {
      const pending = this.#confirmDelete;
      if (pending === undefined || pending.busy === true) return;
      this.#confirmDelete = { ...pending, busy: true, error: undefined };
      this.#render();
      const result = await this.#call("automations.remove", { slug: pending.slug });
      if (result.ok === true) {
        this.#confirmDelete = undefined;
        await this.#load();
        this.#notice = `Moved ${pending.name} to ${result.data.archived}.`;
        this.#render();
      } else {
        this.#confirmDelete = { ...pending, busy: false, error: result.error.message };
        this.#render();
      }
    }

    #render() {
      const data = this.#data;
      const automations = data && Array.isArray(data.automations) ? data.automations : [];
      const errors = data && Array.isArray(data.errors) ? data.errors : [];
      const editing = this.#editing;
      const pending = this.#confirmDelete;

      let body = "";
      if (this.#error !== undefined) body += `<p class="error" role="alert">${escapeHtml(this.#error)}</p>`;
      if (this.#notice !== undefined) body += `<p class="notice" role="status">${escapeHtml(this.#notice)}</p>`;
      if (errors.length > 0) {
        body += `<ul class="error-list" role="alert">${errors.map((error) => `<li>${escapeHtml(error.file ?? "definition")}: ${escapeHtml(error.message ?? "rejected")}</li>`).join("")}</ul>`;
      }
      if (this.#loading === true && data === undefined) {
        body += `<p class="empty">Loading automations…</p>`;
      } else if (data !== undefined && automations.length === 0) {
        body += `<p class="empty">No automations defined in ${escapeHtml(data.directory ?? "the definitions directory")}.</p>`;
      } else {
        body += automations.map((automation) => this.#renderAutomation(automation)).join("");
      }

      const directory = data && typeof data.directory === "string" ? data.directory : "";
      const host = data && typeof data.hostIdentity === "string" && data.hostIdentity !== "" ? data.hostIdentity : "unset";
      // No data yet (loading, or the list failed): do not claim a host we have not heard from.
      const meta = data === undefined ? "" : directory === "" ? `host ${host}` : `${directory} · host ${host}`;

      let dialog = "";
      if (editing !== undefined) dialog = this.#renderEditDialog(editing);
      else if (pending !== undefined) dialog = this.#renderDeleteDialog(pending);

      this.#root.innerHTML = `<style>${PANEL_STYLES}</style>
        <div class="panel">
          <header class="panel-header">
            <div>
              <h2>Automations</h2>
              ${meta === "" ? "" : `<p class="meta">${escapeHtml(meta)}</p>`}
            </div>
            <div class="ui-toolbar-group">
              <button class="ui-button ui-button--action ui-button--compact" data-action="refresh"${this.#loading === true ? " disabled" : ""}>Refresh</button>
            </div>
          </header>
          ${body}
        </div>
        ${dialog}`;

      if (editing !== undefined) {
        const textarea = this.#root.querySelector("textarea.draft");
        if (textarea instanceof HTMLTextAreaElement) textarea.value = editing.text;
        const element = this.#root.querySelector("dialog.edit-dialog");
        if (element instanceof HTMLDialogElement && !element.open) element.showModal();
        // A modal focuses the first field and puts the caret at the end of its
        // text, leaving the visible file scrolled to the prompt body with the
        // front matter — the schedule, timezone, host — out of sight. The file
        // opens at the top instead; the whole definition is editable either way.
        if (textarea instanceof HTMLTextAreaElement) {
          textarea.setSelectionRange(0, 0);
          textarea.scrollTop = 0;
        }
      } else if (pending !== undefined) {
        const element = this.#root.querySelector("dialog.delete-dialog");
        if (element instanceof HTMLDialogElement && !element.open) element.showModal();
      }
    }

    #renderAutomation(automation) {
      const slug = escapeHtml(automation.slug);
      const busy = this.#busy.has(automation.slug);
      const disabled = busy ? " disabled" : "";
      const pills = [
        automation.enabled === false ? `<span class="pill off">disabled</span>` : "",
        automation.hostMatch === false ? `<span class="pill warn">not this host</span>` : "",
      ].join("");
      const hosts = automation.hostMatch === false && Array.isArray(automation.hosts)
        ? `<div><dt>Hosts</dt><dd>${escapeHtml(automation.hosts.join(", "))}</dd></div>`
        : "";
      return `<article class="automation${automation.enabled === false ? " is-disabled" : ""}">
        <div class="row-main">
          <div class="identity">
            <strong>${escapeHtml(automation.name ?? automation.slug)}</strong>
            <code class="slug">${slug}</code>
            ${pills}
          </div>
          <div class="controls">
            <button class="ui-button ui-button--compact" data-action="run" data-slug="${slug}"${disabled}>Run now</button>
            <button class="ui-button ui-button--compact" data-action="toggle" data-slug="${slug}"${disabled}>${automation.enabled === false ? "Enable" : "Disable"}</button>
            <button class="ui-button ui-button--compact" data-action="edit" data-slug="${slug}"${disabled}>Edit</button>
            <button class="ui-button ui-button--compact danger" data-action="delete" data-slug="${slug}"${disabled}>Delete</button>
          </div>
        </div>
        <dl class="facts">
          <div><dt>Schedule</dt><dd>${escapeHtml(scheduleLabel(automation.schedule))} · ${escapeHtml(automation.timezone ?? "?")}</dd></div>
          <div><dt>Next</dt><dd>${escapeHtml(nextLabel(automation.next))}</dd></div>
          <div><dt>Last run</dt><dd>${escapeHtml(lastLabel(automation.last))}</dd></div>
          ${hosts}
        </dl>
      </article>`;
    }

    #renderEditDialog(editing) {
      const error = editing.error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(editing.error)}</p>`;
      const note = editing.saving === true ? "Saving…" : `Editing ${editing.slug}.md. Saving validates the whole file before it replaces the running definition.`;
      return `<dialog class="edit-dialog dialog">
        <h3>Edit ${escapeHtml(editing.name)}</h3>
        <p class="dialog-note">${escapeHtml(note)}</p>
        <textarea class="draft" spellcheck="false" aria-label="Definition file"></textarea>
        ${error}
        <div class="dialog-footer">
          <button class="ui-button ui-button--action ui-button--compact" data-action="cancel-edit"${editing.saving === true ? " disabled" : ""}>Cancel</button>
          <button class="ui-button ui-button--action ui-button--primary ui-button--compact" data-action="save-edit"${editing.saving === true ? " disabled" : ""}>Save</button>
        </div>
      </dialog>`;
    }

    #renderDeleteDialog(pending) {
      const error = pending.error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(pending.error)}</p>`;
      const note = pending.busy === true ? "Moving…" : `Delete ${pending.name}?`;
      return `<dialog class="delete-dialog dialog">
        <h3>${escapeHtml(note)}</h3>
        <p>The definition moves into <span class="path">.state/archive/</span> with a timestamp; nothing is deleted permanently, and the archived file can be moved back to restore it.</p>
        ${error}
        <div class="dialog-footer">
          <button class="ui-button ui-button--action ui-button--compact" data-action="cancel-delete"${pending.busy === true ? " disabled" : ""}>Cancel</button>
          <button class="ui-button ui-button--action ui-button--compact danger" data-action="confirm-delete"${pending.busy === true ? " disabled" : ""}>Move to archive</button>
        </div>
      </dialog>`;
    }
  }

  customElements.define("pi-web-scheduler-panel", SchedulerPanel);
}

/** Set by `start`; the shadow root registers against it on connect. */
function panelStyles() {
  return hostStyles;
}
let hostStyles;

const plugin = {
  apiVersion: 5,
  name: "Airi file scheduler",
  requires: [stylesCapability],
  activate({ html, svg }) {
    definePanel();
    return {
      start({ capabilities }) {
        hostStyles = capabilities.resolve(stylesCapability);
      },
      contributions: {
        applicationPanels: [
          {
            id: "scheduler.automations",
            title: "Automations",
            order: 62,
            icon: svg`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>`,
            render: (context) => html`<pi-web-scheduler-panel .context=${context}></pi-web-scheduler-panel>`,
          },
        ],
      },
    };
  },
};

export default plugin;
