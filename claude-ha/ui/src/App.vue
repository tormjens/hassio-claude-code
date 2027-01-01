<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import {
  ArrowUp,
  Bot,
  Check,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  FilePenLine,
  FilePlus,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Info,
  Lightbulb,
  Loader2,
  Menu,
  Paperclip,
  FileText,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  TriangleAlert,
  Trash2,
  Undo2,
  Wrench,
  X,
} from '@lucide/vue';
import {
  connect,
  currentSession,
  currentView,
  deleteSession,
  interrupt,
  newSession,
  renameSession,
  respondPermission,
  answerQuestion,
  attachmentUrl,
  revertSession,
  pushError,
  uploadFile,
  selectSession,
  sendMessage,
  setModel,
  setPermissionMode,
  state,
} from './store';
import type { Attachment, PermissionModeUi, QuestionRequest, TranscriptItem } from '../../server/src/protocol';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select';
import { Toaster } from '@/components/ui/sonner';
import Markdown from '@/components/Markdown.vue';
import UsageMeter from '@/components/UsageMeter.vue';
import { FILE_EDIT_TOOLS, fileEditView, type FileEditView } from '@/lib/diff';
import { isAboutDashboards, isTipDismissed, rememberTipDismissed } from '@/lib/browser-tip';
import { t, tr } from '@/i18n';

const DEFAULT_MODEL = '__default__';

const draft = ref('');
const scroller = ref<HTMLElement | null>(null);
const sidebarOpen = ref(false); // drawer state on mobile; the sidebar is always visible from md up
const setupOpen = ref(false);

// AskUserQuestion state, keyed by request id: current step and per-question picks.
const askStep = reactive<Record<string, number>>({});
const askSel = reactive<Record<string, Record<number, string[]>>>({});

const busy = computed(
  () => currentView.value?.status === 'running' || currentView.value?.status === 'waiting_permission',
);

const awaitingReply = computed(() => {
  const v = currentView.value;
  if (!v || v.status !== 'running') return false;
  const last = v.items[v.items.length - 1];
  return !last || last.kind === 'user';
});

// Suggest the Claude Browser add-on under a dashboard chat, once Claude has
// answered, until the user installs it or closes the tip.
const browserTipDismissed = ref(isTipDismissed());
const showBrowserTip = computed(() => {
  const v = currentView.value;
  return (
    !browserTipDismissed.value &&
    state.browserAddon?.available === false &&
    v?.status === 'idle' &&
    v.items.some((i) => i.kind === 'assistant_text') &&
    isAboutDashboards(v.items)
  );
});
// Home Assistant's own redirect, since the add-on pages moved between versions.
const browserAddonUrl = computed(() =>
  state.browserAddon?.slug ? `/_my_redirect/supervisor_addon?addon=${encodeURIComponent(state.browserAddon.slug)}` : null,
);
function dismissBrowserTip() {
  browserTipDismissed.value = true;
  rememberTipDismissed();
}

const modes = computed<Array<{ label: string; value: PermissionModeUi }>>(() =>
  (['ask', 'acceptEdits', 'plan'] as const).map((value) => ({ value, label: t(`modes.${value}`) })),
);
const modeLabel = (v?: string) => modes.value.find((m) => m.value === v)?.label ?? t('modes.ask');

const auth = computed(() => state.settings?.auth ?? null);
const authConfigured = computed(() => auth.value?.configured ?? false);
const isOauth = computed(() => auth.value?.method === 'oauth');

const models = computed(() => state.settings?.models ?? []);
const currentModel = computed(() => currentSession.value?.model ?? DEFAULT_MODEL);
const currentModelLabel = computed(() => {
  const m = currentSession.value?.model;
  if (!m) return t('composer.defaultModel');
  return models.value.find((x) => x.value === m)?.label ?? m;
});
function onModelChange(v: unknown) {
  const value = String(v);
  setModel(value === DEFAULT_MODEL ? undefined : value);
}

const greeting = computed(() => {
  const h = new Date().getHours();
  return t(h < 12 ? 'empty.morning' : h < 18 ? 'empty.afternoon' : 'empty.evening');
});

const examples = computed(() => [t('empty.example1'), t('empty.example2'), t('empty.example3')]);

/** The server names every new chat "New chat" until its first message. */
const sessionTitle = (title?: string | null) => (!title || title === 'New chat' ? t('sidebar.newChat') : title);

// Files attached to the message being composed. Each uploads as soon as it is
// added; the message only references the ids once they are all done.
interface PendingFile {
  key: number;
  name: string;
  size: number;
  isImage: boolean;
  preview?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: Attachment;
}
const MAX_FILES = 10;
const pendingFiles = ref<PendingFile[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
let fileSeq = 0;
const ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,application/pdf,text/*,.yaml,.yml,.json,.log,.txt,.md,.csv,.xml,.conf,.ini,.toml,.js,.py,.sh,.jinja,.j2';

const uploading = computed(() => pendingFiles.value.some((f) => f.status === 'uploading'));
const readyFiles = computed(() => pendingFiles.value.filter((f) => f.status === 'ready' && f.attachment));
// With send_while_working on, the CLI folds a message sent mid-turn into the
// running turn at its next tool call, or runs it right after the turn ends.
const queueing = computed(() => busy.value && state.settings?.sendWhileWorking !== false);
const canSend = computed(
  () => (!!draft.value.trim() || readyFiles.value.length > 0) && !uploading.value && (!busy.value || queueing.value),
);

function formatSize(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(n / 1024))} KB`;
}

/** Clipboard screenshots all arrive as "image.png"; give them a useful name. */
function pastedName(file: File): string {
  if (file.name && file.name !== 'image.png') return file.name;
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  return `screenshot-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
}

function addFiles(files: Iterable<File>, pasted = false) {
  for (const file of files) {
    if (pendingFiles.value.length >= MAX_FILES) {
      pushError(t('composer.tooManyFiles', { max: MAX_FILES }));
      break;
    }
    const name = pasted ? pastedName(file) : file.name;
    const isImage = file.type.startsWith('image/');
    const entry = reactive<PendingFile>({
      key: ++fileSeq,
      name,
      size: file.size,
      isImage,
      preview: isImage ? URL.createObjectURL(file) : undefined,
      status: 'uploading',
    });
    pendingFiles.value.push(entry);
    uploadFile(file, name)
      .then((att) => {
        entry.attachment = att;
        entry.status = 'ready';
      })
      .catch((err: Error) => {
        pushError(err.message);
        removeFile(entry.key);
      });
  }
}

function removeFile(key: number) {
  const i = pendingFiles.value.findIndex((f) => f.key === key);
  if (i < 0) return;
  const [f] = pendingFiles.value.splice(i, 1);
  if (f.preview) URL.revokeObjectURL(f.preview);
}

function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.files) addFiles([...input.files]);
  input.value = '';
}

function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files, true);
}

function onDrop(e: DragEvent) {
  dragging.value = false;
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length) addFiles(files);
}

function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes('Files')) dragging.value = true;
}

function submit() {
  if (!canSend.value) return;
  const text = draft.value.trim();
  sendMessage(text, readyFiles.value.map((f) => f.attachment!.id));
  draft.value = '';
  for (const f of pendingFiles.value) if (f.preview) URL.revokeObjectURL(f.preview);
  pendingFiles.value = [];
}
function useExample(text: string) {
  sendMessage(text);
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
}

function fmtInput(input: unknown, partial?: string): string {
  if (partial) return partial;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

const toolLabel = (name: string) => name.replace('mcp__ha__', '').replace('mcp__homeassistant__', '');

// Claude-style tool rows: a short verb plus the argument that matters.
// Verbs live under "tools.<name>" in the locale files; aliases share one.
const TOOL_ALIASES: Record<string, string> = { MultiEdit: 'Edit', NotebookEdit: 'Edit', Task: 'Agent' };
const toolVerb = (name: string) => {
  const label = toolLabel(name);
  return tr(`tools.${TOOL_ALIASES[label] ?? label}`) ?? label;
};

function toolSummary(item: TranscriptItem): string {
  if (item.kind !== 'tool_use' || !item.input || typeof item.input !== 'object') return '';
  const i = item.input as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) ? v.join(', ') : '');
  switch (toolLabel(item.name)) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return baseName(str(i.file_path));
    case 'NotebookEdit':
      return baseName(str(i.notebook_path));
    case 'Bash':
      return str(i.description) || str(i.command);
    case 'Grep':
      return i.path ? t('tools.grepIn', { pattern: str(i.pattern), path: baseName(str(i.path)) }) : str(i.pattern);
    case 'WebFetch':
      return str(i.url);
    case 'WebSearch':
      return str(i.query);
    case 'TodoWrite':
      return Array.isArray(i.todos) ? t('tools.todoItems', { count: i.todos.length }) : '';
    case 'ha_call_service': {
      const target = i.target as Record<string, unknown> | undefined;
      const svc = [str(i.domain), str(i.service)].filter(Boolean).join('.');
      const ent = str(target?.entity_id) || str(target?.area_id) || str(target?.device_id);
      return ent ? `${svc} → ${ent}` : svc;
    }
    case 'ha_get_states':
      return str(i.entity_id) || str(i.domain) || str(i.search);
    case 'ha_get_logs':
      return str(i.filter);
    case 'ha_get_areas_devices':
      return str(i.search);
  }
  // Fall back to the first short string argument.
  for (const v of Object.values(i)) if (typeof v === 'string' && v) return v.split('\n')[0];
  return '';
}

const toolRunning = (item: TranscriptItem) =>
  item.kind === 'tool_use' && (item.status === 'streaming' || item.status === 'pending' || item.status === 'running');
const toolFailed = (item: TranscriptItem) => item.kind === 'tool_use' && (item.status === 'error' || item.status === 'denied');

// Thinking blocks are open while streaming and fold away when done, like Claude;
// once the user toggles one, their choice wins.
const thinkingOpen = reactive<Record<string, boolean>>({});
const isThinkingOpen = (item: TranscriptItem) => thinkingOpen[item.id] ?? !!(item.kind === 'thinking' && item.partial);
function thinkingLabel(idx: number): string {
  const items = currentView.value?.items ?? [];
  const item = items[idx];
  const next = items[idx + 1];
  if (!item || !next) return t('transcript.thoughtProcess');
  const secs = Math.round((next.ts - item.ts) / 1000);
  return secs >= 1 ? t('transcript.thoughtFor', { seconds: secs }) : t('transcript.thoughtProcess');
}
const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const editViewCache = new Map<string, FileEditView | null>();
function editView(item: TranscriptItem): FileEditView | null {
  if (item.kind !== 'tool_use') return null;
  const settled = item.status !== 'streaming';
  if (settled && editViewCache.has(item.id)) return editViewCache.get(item.id) ?? null;
  const view = fileEditView(item.name, item.input);
  if (settled) editViewCache.set(item.id, view);
  return view;
}

// ---- AskUserQuestion (rendered as a step-by-step card) ----
const stepOf = (req: QuestionRequest) => askStep[req.requestId] ?? 0;
const picksFor = (req: QuestionRequest, qi: number) => askSel[req.requestId]?.[qi] ?? [];
const isPicked = (req: QuestionRequest, qi: number, label: string) => picksFor(req, qi).includes(label);
function pick(req: QuestionRequest, qi: number, label: string, multi: boolean) {
  const per = (askSel[req.requestId] ??= {});
  const cur = per[qi] ?? [];
  if (multi) per[qi] = cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label];
  else per[qi] = [label];
}
const stepAnswered = (req: QuestionRequest) => picksFor(req, stepOf(req)).length > 0;
const isLastStep = (req: QuestionRequest) => stepOf(req) >= req.questions.length - 1;
function nextStep(req: QuestionRequest) {
  if (!stepAnswered(req)) return;
  if (isLastStep(req)) submitQuestion(req);
  else askStep[req.requestId] = stepOf(req) + 1;
}
function prevStep(req: QuestionRequest) {
  askStep[req.requestId] = Math.max(0, stepOf(req) - 1);
}
function submitQuestion(req: QuestionRequest) {
  const answers = req.questions.map((_, i) => askSel[req.requestId]?.[i] ?? []);
  answerQuestion(req.requestId, answers);
}

function pickSession(id: string) {
  selectSession(id);
  sidebarOpen.value = false;
}
function startChat() {
  newSession();
  sidebarOpen.value = false;
}
function promptRename(id: string, current: string) {
  const title = window.prompt(t('sidebar.renamePrompt'), sessionTitle(current));
  if (title && title.trim()) renameSession(id, title.trim());
}
function confirmDelete(id: string, title: string) {
  if (window.confirm(t('sidebar.deleteConfirm', { title: sessionTitle(title) }))) deleteSession(id);
}

// Follow the bottom of the transcript while Claude streams (text, thinking, tool
// input), unless the user has scrolled up to read something. Streaming grows
// existing items without changing the item count, so watch the DOM itself.
const stickToBottom = ref(true);
let scrollFrame = 0;

function scrollToBottom(force = false) {
  if (force) stickToBottom.value = true;
  if (!stickToBottom.value || scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    const el = scroller.value;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    // Keep streaming thinking blocks scrolled to their latest line too.
    el.querySelectorAll<HTMLElement>('[data-autoscroll]').forEach((p) => (p.scrollTop = p.scrollHeight));
  });
}

function onScroll() {
  const el = scroller.value;
  if (!el) return;
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

const observer = new MutationObserver(() => scrollToBottom());
watch(scroller, (el, old) => {
  if (old) observer.disconnect();
  if (el) observer.observe(el, { childList: true, subtree: true, characterData: true });
});
onBeforeUnmount(() => observer.disconnect());

// Always bring these into view: switching chats, sending a message, and Claude
// asking for approval or an answer (otherwise the card sits below the fold).
watch(() => state.currentId, () => nextTick(() => scrollToBottom(true)));
watch(
  () => {
    const v = currentView.value;
    return [v?.items[v.items.length - 1]?.kind === 'user' ? v.items.length : 0, v?.pending.length ?? 0, v?.questions.length ?? 0];
  },
  ([user, pending, questions], [oldUser, oldPending, oldQuestions]) => {
    if (user > oldUser || pending > oldPending || questions > oldQuestions) nextTick(() => scrollToBottom(true));
  },
);

connect();
</script>

<template>
  <div class="relative flex h-full overflow-hidden bg-background text-foreground text-sm">
    <!-- Mobile drawer backdrop -->
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-30 bg-black/50 backdrop-blur-sm md:hidden"
      @click="sidebarOpen = false"
    />

    <!-- Sidebar -->
    <aside
      class="fixed inset-y-0 left-0 z-40 flex w-[17rem] shrink-0 flex-col border-r bg-background transition-transform duration-200 ease-out md:static md:z-auto md:w-64 md:translate-x-0"
      :class="sidebarOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'"
    >
      <div class="flex items-center gap-2.5 px-4 py-3.5">
        <div class="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-sm">
          <Bot class="size-5" />
        </div>
        <div class="min-w-0 leading-tight">
          <p class="font-semibold">{{ t('app.name') }}</p>
          <p class="truncate text-xs text-muted-foreground">{{ t('app.tagline') }}</p>
        </div>
        <Button size="icon" variant="ghost" class="ml-auto md:hidden" :title="t('sidebar.closeMenu')" @click="sidebarOpen = false">
          <X class="size-4" />
        </Button>
      </div>

      <div class="px-3">
        <Button variant="outline" class="w-full justify-start gap-2 shadow-sm" @click="startChat">
          <MessageSquarePlus class="size-4" /> {{ t('sidebar.newChat') }}
        </Button>
      </div>

      <p v-if="state.sessions.length" class="px-4 pb-1.5 pt-4 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {{ t('sidebar.recent') }}
      </p>
      <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-2" :class="state.sessions.length ? '' : 'flex items-center justify-center'">
        <ul v-if="state.sessions.length" class="space-y-0.5">
          <li v-for="s in state.sessions" :key="s.id">
            <div
              class="group flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 transition-colors"
              :class="s.id === state.currentId ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'"
              @click="pickSession(s.id)"
            >
              <MessageSquareText class="size-4 shrink-0 opacity-70" />
              <span class="flex-1 truncate">{{ sessionTitle(s.title) }}</span>
              <span class="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                <Button size="icon" variant="ghost" class="size-6" :title="t('sidebar.rename')" @click.stop="promptRename(s.id, s.title)">
                  <Pencil class="size-3.5" />
                </Button>
                <Button size="icon" variant="ghost" class="size-6 text-muted-foreground hover:text-destructive" :title="t('sidebar.delete')" @click.stop="confirmDelete(s.id, s.title)">
                  <Trash2 class="size-3.5" />
                </Button>
              </span>
            </div>
          </li>
        </ul>
        <div v-else class="px-4 text-center text-xs text-muted-foreground">
          <MessageSquareText class="mx-auto mb-2 size-6 opacity-40" />
          {{ t('sidebar.noChats') }}
        </div>
      </div>

      <div class="border-t p-3">
        <UsageMeter />
        <button
          class="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent"
          @click="setupOpen = true"
        >
          <div
            class="grid size-8 shrink-0 place-items-center rounded-lg"
            :class="authConfigured ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'"
          >
            <component :is="authConfigured ? ShieldCheck : ShieldAlert" class="size-4" />
          </div>
          <div class="min-w-0 flex-1 leading-tight">
            <p class="truncate text-[13px] font-medium">{{ isOauth ? t('auth.subscription') : t('auth.apiKey') }}</p>
            <p class="truncate text-xs text-muted-foreground">{{ authConfigured ? t('auth.connected') : t('auth.notSignedIn') }}</p>
          </div>
          <span class="shrink-0 text-[11px] text-muted-foreground">v{{ state.settings?.version ?? '' }}</span>
        </button>
      </div>
    </aside>

    <!-- Main -->
    <main class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-14 items-center gap-2 border-b px-3 sm:px-4">
        <Button size="icon" variant="ghost" class="md:hidden" :title="t('sidebar.openMenu')" @click="sidebarOpen = true">
          <Menu class="size-5" />
        </Button>
        <div class="min-w-0 leading-tight">
          <p class="truncate font-semibold">{{ sessionTitle(currentSession?.title) }}</p>
          <p class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span
              class="inline-block size-1.5 rounded-full"
              :class="state.connection === 'open' ? 'bg-success' : state.connection === 'connecting' ? 'bg-warning' : 'bg-destructive'"
            />
            {{ t(`connection.${state.connection}`) }}
          </p>
        </div>
        <div class="ml-auto flex items-center gap-2">
          <Button
            v-if="state.git?.isRepo && state.git.dirty && currentSession"
            size="sm"
            variant="outline"
            class="gap-1.5"
            @click="revertSession(currentSession.id)"
          >
            <Undo2 class="size-3.5" /> <span class="hidden sm:inline">{{ t('header.revertChanges') }}</span><span class="sm:hidden">{{ t('header.revert') }}</span>
          </Button>
          <Button size="icon" variant="ghost" class="rounded-full" :title="t('header.newChat')" @click="startChat">
            <Plus class="size-5" />
          </Button>
        </div>
      </header>

      <Alert
        v-if="!authConfigured"
        class="mx-3 mt-3 w-auto border-warning/40 bg-warning/5 text-warning [&>svg]:text-warning"
      >
        <ShieldAlert />
        <AlertTitle>{{ isOauth ? t('auth.notSignedIn') : t('auth.noApiKey') }}</AlertTitle>
        <AlertDescription class="text-warning/90">
          <span v-if="isOauth">
            {{ t('auth.oauthHelpBefore') }} <code class="rounded bg-warning/10 px-1">claude setup-token</code>
            {{ t('auth.oauthHelpAfter') }}
          </span>
          <span v-else>
            {{ t('auth.apiKeyHelp') }}
          </span>
          <Button size="sm" variant="outline" class="mt-2 w-fit border-warning/40" @click="setupOpen = true">
            {{ t('auth.howToSetUp') }}
          </Button>
        </AlertDescription>
      </Alert>

      <!-- Transcript -->
      <div ref="scroller" class="flex-1 overflow-y-auto px-3 py-4 sm:px-4 sm:py-6" @scroll.passive="onScroll">
        <template v-if="currentView && currentView.items.length">
          <div class="mx-auto flex max-w-3xl flex-col gap-5">
            <template v-for="(item, idx) in currentView.items" :key="item.id">
              <div v-if="item.kind === 'user'" class="flex animate-message-in flex-col items-end gap-1.5">
                <div v-if="item.attachments?.length" class="flex max-w-[85%] flex-wrap items-end justify-end gap-1.5 sm:max-w-[75%]">
                  <template v-for="a in item.attachments" :key="a.id">
                    <a
                      v-if="a.kind === 'image'"
                      :href="attachmentUrl(a.id)"
                      target="_blank"
                      rel="noopener"
                      class="block overflow-hidden rounded-xl border bg-muted shadow-sm"
                      :title="a.name"
                    >
                      <img :src="attachmentUrl(a.id)" :alt="a.name" class="max-h-48 max-w-64 object-contain" loading="lazy" />
                    </a>
                    <a
                      v-else
                      :href="attachmentUrl(a.id)"
                      :download="a.name"
                      class="flex max-w-64 items-center gap-2 rounded-xl border bg-card px-3 py-2 text-sm shadow-sm hover:bg-accent"
                      :title="a.name"
                    >
                      <FileText class="size-4 shrink-0 text-muted-foreground" />
                      <span class="truncate">{{ a.name }}</span>
                      <span class="shrink-0 text-xs text-muted-foreground">{{ formatSize(a.size) }}</span>
                    </a>
                  </template>
                </div>
                <div
                  v-if="item.text"
                  class="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-primary-foreground shadow-sm sm:max-w-[75%]"
                >
                  {{ item.text }}
                </div>
              </div>

              <div v-else-if="item.kind === 'assistant_text'" class="flex animate-message-in gap-3">
                <div class="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                  <Sparkles class="size-4" />
                </div>
                <div class="min-w-0 flex-1 pt-0.5">
                  <Markdown :text="item.text" />
                  <span v-if="item.partial" class="ml-0.5 inline-block h-4 w-[2px] -translate-y-0.5 animate-pulse bg-foreground align-middle" />
                </div>
              </div>

              <!-- Thinking: a quiet, foldable line like Claude's -->
              <Collapsible
                v-else-if="item.kind === 'thinking'"
                :open="isThinkingOpen(item)"
                class="-my-2 ml-10 animate-message-in"
                @update:open="(v: boolean) => (thinkingOpen[item.id] = v)"
              >
                <CollapsibleTrigger class="group flex items-center gap-1.5 rounded-md py-1 text-[13px] text-muted-foreground hover:text-foreground">
                  <Lightbulb class="size-3.5 shrink-0" />
                  <span v-if="item.partial" class="shimmer-text">{{ t('transcript.thinking') }}</span>
                  <span v-else>{{ thinkingLabel(idx) }}</span>
                  <ChevronRight class="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div
                    class="ml-[7px] mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-4 text-[13px] leading-relaxed text-muted-foreground"
                    :data-autoscroll="item.partial || undefined"
                  >{{ item.text }}</div>
                </CollapsibleContent>
              </Collapsible>

              <!-- Tool calls (file edits show their diff underneath) -->
              <Collapsible
                v-else-if="item.kind === 'tool_use' && !item.hidden"
                :default-open="FILE_EDIT_TOOLS.has(item.name)"
                class="-my-2 ml-10 animate-message-in"
              >
                <CollapsibleTrigger class="group flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 text-left text-[13px] text-muted-foreground hover:text-foreground">
                  <Loader2 v-if="toolRunning(item)" class="size-3.5 shrink-0 animate-spin" />
                  <X v-else-if="toolFailed(item)" class="size-3.5 shrink-0 text-destructive" />
                  <component
                    :is="FILE_EDIT_TOOLS.has(item.name) ? (item.name === 'Write' ? FilePlus : FilePenLine) : Wrench"
                    v-else
                    class="size-3.5 shrink-0"
                  />
                  <span class="shrink-0 font-medium text-foreground/80" :class="toolRunning(item) && 'shimmer-text'">{{ toolVerb(item.name) }}</span>
                  <span
                    v-if="toolSummary(item)"
                    class="min-w-0 truncate font-mono text-[12px]"
                    :title="editView(item)?.file ?? toolSummary(item)"
                  >{{ toolSummary(item) }}</span>
                  <span v-if="editView(item)" class="shrink-0 font-mono text-[11px]">
                    <span v-if="editView(item)!.adds" class="text-success">+{{ editView(item)!.adds }}</span>
                    <span v-if="editView(item)!.dels" class="ml-1 text-destructive">-{{ editView(item)!.dels }}</span>
                  </span>
                  <span v-if="toolFailed(item)" class="shrink-0 text-[11px] text-destructive">{{ tr(`transcript.status.${item.status}`) ?? item.status }}</span>
                  <ChevronRight class="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
                </CollapsibleTrigger>
                <a
                  v-for="img in item.images"
                  :key="img.id"
                  :href="attachmentUrl(img.id)"
                  target="_blank"
                  rel="noopener"
                  class="my-1.5 block w-fit overflow-hidden rounded-xl border bg-muted shadow-sm"
                  :title="toolSummary(item)"
                >
                  <img :src="attachmentUrl(img.id)" :alt="`${toolVerb(item.name)}: ${toolSummary(item)}`" class="max-h-80 max-w-full object-contain" loading="lazy" />
                </a>
                <CollapsibleContent class="ml-[7px] mt-1 space-y-2 border-l-2 pb-1 pl-4 text-xs">
                  <template v-if="FILE_EDIT_TOOLS.has(item.name) && editView(item)">
                    <div
                      v-for="(blk, bi) in editView(item)!.blocks"
                      :key="bi"
                      class="overflow-hidden rounded-lg border bg-background"
                    >
                      <p v-if="blk.title" class="border-b px-2 py-1 text-[11px] font-medium text-muted-foreground">
                        {{ blk.title }}
                      </p>
                      <div class="max-h-80 overflow-auto py-1 font-mono text-[12px] leading-relaxed">
                        <div
                          v-for="(ln, li) in blk.lines"
                          :key="li"
                          class="flex whitespace-pre px-2"
                          :class="ln.type === 'add' ? 'bg-success/10' : ln.type === 'del' ? 'bg-destructive/10' : ''"
                        >
                          <span
                            class="mr-2 shrink-0 select-none"
                            :class="ln.type === 'add' ? 'text-success' : ln.type === 'del' ? 'text-destructive' : 'text-muted-foreground/40'"
                          >{{ ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' ' }}</span><span class="hljs-line" v-html="ln.html || ' '" />
                        </div>
                      </div>
                    </div>
                    <p v-if="item.status === 'denied'" class="text-muted-foreground">{{ t('transcript.changeNotApplied') }}</p>
                    <pre
                      v-if="item.isError && item.result"
                      class="max-h-40 overflow-auto rounded-lg bg-destructive/10 p-2.5 text-destructive"
                    >{{ item.result }}</pre>
                  </template>
                  <template v-else>
                    <pre class="max-h-64 overflow-auto rounded-lg bg-muted/60 p-2.5">{{ fmtInput(item.input, item.inputPartial) }}</pre>
                    <pre
                      v-if="item.result"
                      class="max-h-64 overflow-auto rounded-lg p-2.5"
                      :class="item.isError ? 'bg-destructive/10 text-destructive' : 'bg-muted/60'"
                    >{{ item.result }}</pre>
                  </template>
                </CollapsibleContent>
              </Collapsible>

              <Alert
                v-else-if="item.kind === 'system'"
                class="animate-message-in"
                :variant="item.level === 'error' ? 'destructive' : 'default'"
              >
                <component :is="item.level === 'error' ? TriangleAlert : Info" />
                <AlertDescription class="whitespace-pre-wrap break-words">{{ item.text }}</AlertDescription>
              </Alert>

              <p v-else-if="item.kind === 'result'" class="text-center text-[11px] text-muted-foreground">
                {{ (item.durationMs / 1000).toFixed(1) }}s · {{ t('transcript.turns', { count: item.numTurns }) }} · ${{ item.costUsd.toFixed(4) }}
              </p>
            </template>

            <div v-if="awaitingReply" class="flex animate-message-in gap-3">
              <div class="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                <Sparkles class="size-4" />
              </div>
              <div class="flex items-center gap-1 pt-2.5">
                <span class="typing-dot size-1.5 rounded-full bg-muted-foreground" style="animation-delay: 0ms" />
                <span class="typing-dot size-1.5 rounded-full bg-muted-foreground" style="animation-delay: 150ms" />
                <span class="typing-dot size-1.5 rounded-full bg-muted-foreground" style="animation-delay: 300ms" />
              </div>
            </div>

            <div v-if="showBrowserTip" class="flex animate-message-in items-start gap-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5 text-sm">
              <Lightbulb class="mt-0.5 size-4 shrink-0 text-primary" />
              <div class="min-w-0 flex-1 space-y-1">
                <p class="font-medium">{{ t('browserTip.title') }}</p>
                <p class="text-muted-foreground">{{ t('browserTip.text') }}</p>
                <a
                  v-if="browserAddonUrl"
                  :href="browserAddonUrl"
                  target="_top"
                  class="inline-block pt-1 font-medium text-primary hover:underline"
                >{{ t('browserTip.open') }}</a>
              </div>
              <button
                type="button"
                class="-m-1 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                :title="t('browserTip.dismiss')"
                :aria-label="t('browserTip.dismiss')"
                @click="dismissBrowserTip"
              >
                <X class="size-4" />
              </button>
            </div>

            <!-- AskUserQuestion (step-by-step) -->
            <Card
              v-for="req in currentView.questions"
              :key="req.requestId"
              class="animate-message-in gap-0 overflow-hidden border-primary/40 py-0 shadow-md"
            >
              <div class="flex items-center gap-2 border-b bg-primary/5 px-4 py-2.5 text-sm font-medium">
                <CircleHelp class="size-4 text-primary" /> {{ t('question.title') }}
                <span v-if="req.questions.length > 1" class="ml-auto text-xs font-normal text-muted-foreground">
                  {{ t('question.progress', { current: stepOf(req) + 1, total: req.questions.length }) }}
                </span>
              </div>

              <template v-for="(q, qi) in req.questions" :key="qi">
                <div v-show="qi === stepOf(req)" class="space-y-3 p-4">
                  <div class="flex items-center gap-2">
                    <Badge variant="secondary" class="bg-primary/10 text-primary">{{ q.header }}</Badge>
                    <span v-if="q.multiSelect" class="text-[11px] text-muted-foreground">{{ t('question.selectAll') }}</span>
                  </div>
                  <p class="font-medium">{{ q.question }}</p>
                  <div class="grid gap-2">
                    <button
                      v-for="opt in q.options"
                      :key="opt.label"
                      class="flex items-start gap-3 rounded-xl border p-3 text-left transition-colors"
                      :class="isPicked(req, qi, opt.label)
                        ? 'border-primary bg-primary/5 ring-1 ring-primary'
                        : 'hover:border-primary/40 hover:bg-accent'"
                      @click="pick(req, qi, opt.label, !!q.multiSelect)"
                    >
                      <span
                        class="mt-0.5 grid size-4 shrink-0 place-items-center border"
                        :class="[
                          q.multiSelect ? 'rounded' : 'rounded-full',
                          isPicked(req, qi, opt.label) ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40',
                        ]"
                      >
                        <Check v-if="isPicked(req, qi, opt.label)" class="size-3" />
                      </span>
                      <span class="min-w-0 flex-1">
                        <span class="block font-medium">{{ opt.label }}</span>
                        <span v-if="opt.description" class="block text-xs text-muted-foreground">{{ opt.description }}</span>
                      </span>
                    </button>
                  </div>
                </div>
              </template>

              <CardFooter class="items-center gap-2 border-t px-4 py-3">
                <Button v-if="stepOf(req) > 0" size="sm" variant="ghost" @click="prevStep(req)">
                  <ChevronLeft class="size-4" /> {{ t('question.back') }}
                </Button>
                <div v-if="req.questions.length > 1" class="flex items-center gap-1">
                  <span
                    v-for="(_, i) in req.questions"
                    :key="i"
                    class="size-1.5 rounded-full"
                    :class="i === stepOf(req) ? 'bg-primary' : 'bg-muted-foreground/30'"
                  />
                </div>
                <Button size="sm" class="ml-auto" :disabled="!stepAnswered(req)" @click="nextStep(req)">
                  {{ isLastStep(req) ? t('question.submit') : t('question.next') }}
                  <ChevronRight v-if="!isLastStep(req)" class="size-4" />
                </Button>
              </CardFooter>
            </Card>

            <Card v-for="p in currentView.pending" :key="p.requestId" class="animate-message-in gap-3 border-primary/60 py-4 shadow-md">
              <CardHeader class="px-4">
                <div class="flex items-center gap-2 font-medium">
                  <ShieldAlert class="size-4 text-primary" />
                  {{ p.title ?? t('permission.wantsToUse', { tool: toolLabel(p.toolName) }) }}
                </div>
              </CardHeader>
              <CardContent class="px-4">
                <pre class="max-h-64 overflow-auto rounded-lg bg-muted p-2.5 text-xs">{{ fmtInput(p.input) }}</pre>
              </CardContent>
              <CardFooter class="flex-wrap gap-2 px-4">
                <Button size="sm" @click="respondPermission(p.requestId, 'allow')">
                  <Check class="size-4" /> {{ t('permission.approve') }}
                </Button>
                <Button size="sm" variant="secondary" @click="respondPermission(p.requestId, 'deny')">
                  <X class="size-4" /> {{ t('permission.deny') }}
                </Button>
                <Button v-if="p.canAlwaysAllow" size="sm" variant="ghost" @click="respondPermission(p.requestId, 'allow_always')">
                  <CheckCheck class="size-4" /> {{ t('permission.alwaysAllow') }}
                </Button>
              </CardFooter>
            </Card>
          </div>
        </template>

        <!-- Empty state -->
        <div v-else class="mx-auto flex h-full max-w-md flex-col items-center justify-center gap-4 text-center">
          <div class="grid size-14 place-items-center rounded-2xl bg-muted text-muted-foreground shadow-inner">
            <Bot class="size-7" />
          </div>
          <div class="space-y-1.5">
            <h2 class="text-2xl font-semibold tracking-tight">{{ greeting }}</h2>
            <p class="text-muted-foreground">{{ t('empty.intro') }}</p>
          </div>
          <div class="mt-2 flex w-full flex-col gap-2">
            <button
              v-for="ex in examples"
              :key="ex"
              class="flex items-center gap-2.5 rounded-xl border bg-muted/30 px-3.5 py-2.5 text-left text-sm transition-colors hover:border-primary/40 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="!authConfigured"
              @click="useExample(ex)"
            >
              <Lightbulb class="size-4 shrink-0 text-primary" />
              <span class="flex-1">{{ ex }}</span>
              <ChevronRight class="size-4 shrink-0 text-muted-foreground" />
            </button>
          </div>
        </div>
      </div>

      <!-- Composer -->
      <div class="px-3 pb-3 sm:px-4 sm:pb-4">
        <div class="mx-auto w-full max-w-3xl">
          <div
            class="rounded-2xl border bg-muted/40 shadow-sm transition-colors focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25"
            :class="dragging && 'border-primary ring-2 ring-primary/30'"
            @dragover.prevent="onDragOver"
            @dragleave.self="dragging = false"
            @drop.prevent="onDrop"
          >
            <div v-if="pendingFiles.length" class="flex flex-wrap gap-2 px-3 pt-3">
              <div
                v-for="f in pendingFiles"
                :key="f.key"
                class="group relative flex h-14 items-center overflow-hidden rounded-lg border bg-card text-sm shadow-xs"
                :title="f.name"
              >
                <img v-if="f.preview" :src="f.preview" :alt="f.name" class="h-full w-14 object-cover" />
                <div v-else class="flex max-w-48 items-center gap-2 px-3">
                  <FileText class="size-4 shrink-0 text-muted-foreground" />
                  <div class="min-w-0">
                    <div class="truncate">{{ f.name }}</div>
                    <div class="text-xs text-muted-foreground">{{ formatSize(f.size) }}</div>
                  </div>
                </div>
                <div v-if="f.status === 'uploading'" class="absolute inset-0 grid place-items-center bg-background/60">
                  <Loader2 class="size-4 animate-spin" />
                </div>
                <button
                  type="button"
                  class="absolute right-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-background/90 text-muted-foreground shadow-sm hover:text-foreground"
                  :title="t('composer.remove')"
                  @click="removeFile(f.key)"
                >
                  <X class="size-3" />
                </button>
              </div>
            </div>
            <Textarea
              v-model="draft"
              :rows="1"
              :placeholder="queueing ? t('composer.placeholderQueue') : t('composer.placeholder')"
              class="min-h-[52px] max-h-52 resize-none border-0 bg-transparent px-4 pt-3.5 text-base shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
              @keydown="onKey"
              @paste="onPaste"
            />
            <div class="flex items-center gap-1 px-2.5 pb-2.5">
              <div class="flex min-w-0 flex-1 items-center gap-1">
                <input ref="fileInput" type="file" multiple :accept="ACCEPT" class="hidden" @change="onFilePicked" />
                <Button
                  size="icon"
                  variant="ghost"
                  class="size-8 shrink-0 text-muted-foreground"
                  :title="t('composer.attach')"
                  @click="fileInput?.click()"
                >
                  <Paperclip class="size-4" />
                </Button>
                <Select :model-value="currentModel" @update:model-value="onModelChange">
                  <SelectTrigger
                    size="sm"
                    class="h-8 min-w-0 max-w-[45%] gap-1.5 border-0 bg-transparent text-muted-foreground shadow-none hover:bg-accent focus-visible:ring-0 data-[state=open]:bg-accent"
                    :title="t('composer.model')"
                  >
                    <Sparkles class="size-3.5 shrink-0" />
                    <span class="truncate">{{ currentModelLabel }}</span>
                  </SelectTrigger>
                  <SelectContent align="start">
                    <SelectItem v-for="m in models" :key="m.value" :value="m.value">{{ m.label }}</SelectItem>
                  </SelectContent>
                </Select>

                <Select
                  :model-value="currentSession?.permissionMode ?? 'ask'"
                  @update:model-value="(v) => setPermissionMode(v as PermissionModeUi)"
                >
                  <SelectTrigger
                    size="sm"
                    class="h-8 min-w-0 gap-1.5 border-0 bg-transparent text-muted-foreground shadow-none hover:bg-accent focus-visible:ring-0 data-[state=open]:bg-accent"
                    :title="t('composer.permissionMode')"
                  >
                    <ShieldAlert class="size-3.5 shrink-0" />
                    <span class="hidden truncate sm:inline">{{ modeLabel(currentSession?.permissionMode) }}</span>
                  </SelectTrigger>
                  <SelectContent align="start">
                    <SelectItem v-for="m in modes" :key="m.value" :value="m.value">{{ m.label }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div class="flex shrink-0 items-center gap-2">
                <Button v-if="busy" size="icon" variant="secondary" class="size-9 rounded-full" :title="t('composer.stop')" @click="interrupt">
                  <Square class="size-4 fill-current" />
                </Button>
                <Button
                  size="icon"
                  class="size-9 rounded-full transition-transform active:scale-95 disabled:opacity-40"
                  :disabled="!canSend"
                  :title="queueing ? t('composer.sendQueue') : t('composer.send')"
                  @click="submit"
                >
                  <ArrowUp class="size-5" />
                </Button>
              </div>
            </div>
          </div>
          <p class="mt-1.5 text-center text-[11px] text-muted-foreground">{{ t('composer.hint') }}</p>
        </div>
      </div>
    </main>

    <!-- Setup / authentication dialog -->
    <Dialog v-model:open="setupOpen">
      <DialogContent class="max-w-lg">
        <DialogHeader>
          <DialogTitle>{{ t('setup.title') }}</DialogTitle>
          <DialogDescription>{{ isOauth ? t('setup.oauthDescription') : t('setup.apiKeyDescription') }}</DialogDescription>
        </DialogHeader>

        <div v-if="isOauth" class="space-y-4 text-sm">
          <p>{{ t('setup.oauthIntro') }}</p>
          <ol class="list-decimal space-y-2 pl-5 marker:text-muted-foreground">
            <li>{{ t('setup.oauthStep1') }}</li>
          </ol>
          <pre class="overflow-auto rounded-lg bg-muted p-2.5 text-xs">claude setup-token</pre>
          <ol class="list-decimal space-y-2 pl-5 marker:text-muted-foreground" start="2">
            <li>{{ t('setup.oauthStep2') }}</li>
            <li>{{ t('setup.oauthStep3') }}</li>
          </ol>
          <Alert
            :variant="authConfigured ? 'default' : 'destructive'"
            :class="authConfigured ? 'border-success/40 text-success [&>svg]:text-success' : ''"
          >
            <component :is="authConfigured ? CircleCheck : CircleAlert" />
            <AlertTitle>{{ authConfigured ? t('setup.tokenConfigured') : t('setup.tokenMissing') }}</AlertTitle>
          </Alert>
        </div>

        <div v-else class="space-y-3 text-sm">
          <p>{{ t('setup.apiKeyIntro') }}</p>
          <p class="text-muted-foreground">
            {{ t('setup.apiKeySwitchBefore') }} <code>oauth</code> {{ t('setup.apiKeySwitchMiddle') }}
            <code>claude setup-token</code> {{ t('setup.apiKeySwitchAfter') }}
          </p>
          <Alert
            :variant="authConfigured ? 'default' : 'destructive'"
            :class="authConfigured ? 'border-success/40 text-success [&>svg]:text-success' : ''"
          >
            <component :is="authConfigured ? CircleCheck : CircleAlert" />
            <AlertTitle>{{ authConfigured ? t('setup.apiKeyConfigured') : t('setup.apiKeyMissing') }}</AlertTitle>
          </Alert>
        </div>

        <DialogFooter>
          <Button variant="secondary" @click="setupOpen = false">{{ t('setup.close') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Toaster rich-colors position="top-center" />
  </div>
</template>
