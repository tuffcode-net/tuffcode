/**
 * Prompt planning for one turn: brain selection plus the shared assembler.
 *
 * The runner and `prompt.preview` both call `planPrompt`, so what the preview shows is
 * what a tool-capable adapter receives. The turn's tool options decide which skills may
 * be offered: a body that routes work through the `config` tool is never injected into
 * a turn whose adapter cannot call it. Nothing here reads planning documents; the only
 * files it reads are the repository's own rule files (`AGENTS.md`, `CLAUDE.md`,
 * `.tuffcode/rules/*.md`) and the skill bodies the message asks for. The other
 * user-authored input is `settings.customInstructions`.
 */
import type { Project, Settings, Thread, ToolProfile, TurnToolOptions } from '@tuffcode/contracts';
import {
  SUBAGENT_TOOL_PROFILES,
  assemblePrompt,
  estimateTokens,
  promptPlatform,
  type AssembledPrompt,
  type PromptCapabilities,
} from '@tuffcode/prompt';
import { assembleBrain, type BrainAssembly } from '../brain/service.js';
import { renderBrainEntries } from '../brain/selector.js';
import type { Repos } from '../db/repos/index.js';
import { expandMentionFiles } from '../mentions/expand.js';
import { discoverSkills, readSkillBody, skillRoots } from '../skills/discover.js';
import {
  SKILL_BODY_TOKEN_BUDGET,
  availableSkillsList,
  expandSkillMentions,
  renderSkillSections,
} from '../skills/inject.js';
import { pluginSkillRoots } from '../skills/roots.js';
import {
  BROWSER_AUTOMATION_SKILL,
  SELF_CONFIG_SKILL,
  matchesBrowserAutomationIntent,
  matchesSelfConfigIntent,
} from '../skills/system.js';
import { loadProjectRules } from './rules.js';
import { subagentChildFor } from '../runner/turn-options.js';

export interface PromptPlanInput {
  thread: Thread;
  project: Project;
  /** The user message for this turn; it is the last section, not the system prompt. */
  message: string;
  settings: Settings;
  now?: Date;
  /**
   * What the adapter for this turn can actually run. Unset keeps the planner's
   * construction-time behaviour: every capability the settings allow.
   */
  toolOptions?: TurnToolOptions;
  /** Brain selection already computed for this turn, so it is never assembled twice. */
  brain?: BrainAssembly;
  /** Mention paths the user explicitly confirmed despite the secret guard. */
  confirmedSecrets?: readonly string[];
}

export interface PromptPlan {
  assembly: AssembledPrompt;
  brain: BrainAssembly;
  /** `$name` mentions that matched no skill, so the caller can warn once. */
  unknownSkills: string[];
  /** Comments this prompt carried; the runner stamps them delivered after a complete turn. */
  reviewCommentIds: string[];
}

interface SkillPlan {
  skills: string;
  availableSkills: string;
  unknown: string[];
}

/**
 * What the prompt may promise this turn. Server tools come from the turn's effective
 * options; file tools come from the child profile or the user's enabled-tool list, so a
 * read-only turn carries no editing or shell guidance. A child's profile also decides
 * which server tools it may use: it never gets delegation, skills, browser or
 * diagnostics, and it may correct memory only when it offers a memory write.
 */
function promptCapabilities(
  settings: Settings,
  toolOptions: TurnToolOptions | undefined,
  profile: ToolProfile | undefined,
): PromptCapabilities {
  const allows = (name: string, prefixed = false): boolean =>
    profile === undefined ||
    profile.offer.some((entry) => entry === name || (prefixed && entry.startsWith(`${name}:`)));
  const fileTools: readonly string[] = profile?.offer ?? settings.enabledTools;
  const extraTool = toolOptions?.extra ?? true;
  // A child is forced to extra:false because no profile offers config, but every profile
  // offers mcp, so the mcp capability must follow the child-aware extra rather than the
  // runner's config-only flag. Otherwise the prompt drops the MCP sentence while
  // allowedToolSchemas still offers the tool.
  const extraAllowed = profile === undefined ? extraTool : allows('memory', true);
  return {
    subagent: allows('subagent') && (toolOptions?.subagent ?? settings.capabilities.subagents),
    extra: extraAllowed,
    mcp: extraAllowed && allows('mcp', true) && (toolOptions?.mcp ?? settings.capabilities.connectors),
    todo: allows('todo') && (toolOptions?.todo ?? settings.capabilities.todo),
    skill: allows('skill') && (toolOptions?.skill ?? settings.capabilities.skills),
    webFetch: allows('web_fetch') && (toolOptions?.webFetch ?? settings.capabilities.webFetch),
    webSearch:
      allows('web_search') && (toolOptions?.webSearch ?? settings.capabilities.webSearch),
    browser: allows('browser') && (toolOptions?.browser ?? settings.capabilities.browser),
    diagnostics: allows('diagnostics') && toolOptions?.diagnostics === true,
    memoryWrite: profile === undefined ? extraTool : allows('memory:add'),
    hasSearch: fileTools.includes('grep') || fileTools.includes('glob'),
    hasEdit: fileTools.includes('edit') || fileTools.includes('write'),
    hasShell: fileTools.includes('bash'),
  };
}

/**
 * Skills for one message: mentioned bodies plus the list the `skill` tool loads from.
 * Discovery failures are a skills problem, never a reason to fail the turn.
 */
function planSkills(
  repos: Repos,
  projectPath: string,
  message: string,
  settings: Settings,
  toolOptions: TurnToolOptions | undefined,
): SkillPlan {
  if (!settings.capabilities.skills) return { skills: '', availableSkills: '', unknown: [] };
  // Unset keeps the construction-time behaviour; the runner always passes the turn's
  // effective options once it knows the adapter session.
  const configTool = toolOptions === undefined || toolOptions.extra;
  const skillTool = toolOptions === undefined || toolOptions.skill;
  try {
    const plugins = pluginSkillRoots(repos);
    const all = discoverSkills(projectPath, {
      pluginRoots: plugins,
      onWarning: () => undefined,
    });
    // The self-config skill tells the model to route every change through the config
    // tool. Without that tool the body is an instruction it cannot follow, so the skill
    // is neither injected nor listed for this turn.
    // The browser body is an instruction the model can only follow when the turn offers
    // the browser tool, so it is absent from both the injection and the list otherwise.
    const browserTool = toolOptions === undefined || toolOptions.browser;
    const discovered = all.filter(
      (skill) =>
        (configTool || skill.name !== SELF_CONFIG_SKILL) &&
        (browserTool || skill.name !== BROWSER_AUTOMATION_SKILL),
    );
    if (discovered.length === 0) return { skills: '', availableSkills: '', unknown: [] };
    const roots = skillRoots(projectPath, plugins);
    const readBody = (skill: { path: string }): string => readSkillBody(skill.path, roots);
    const expansion = expandSkillMentions(message, discovered, readBody);
    const sections = [...expansion.sections];
    // A request to change Tuffcode itself loads the built-in body for this turn, so the
    // model routes config changes through the tool instead of editing the database.
    if (
      configTool &&
      matchesSelfConfigIntent(message) &&
      !sections.some((section) => section.name === SELF_CONFIG_SKILL)
    ) {
      const skill = discovered.find((candidate) => candidate.name === SELF_CONFIG_SKILL);
      if (skill !== undefined) {
        const body = readBody(skill).trim();
        const used = sections.reduce((sum, section) => sum + estimateTokens(section.body), 0);
        if (used + estimateTokens(body) <= SKILL_BODY_TOKEN_BUDGET) {
          sections.push({ name: skill.name, body });
        } else {
          expansion.skipped.push(skill.name);
        }
      }
    }
    // A request that asks to drive the browser loads the automation body for this turn,
    // so the model starts from the snapshot, approval and blocked-site rules rather than
    // discovering them by failed actions.
    if (
      browserTool &&
      matchesBrowserAutomationIntent(message) &&
      !sections.some((section) => section.name === BROWSER_AUTOMATION_SKILL)
    ) {
      const skill = discovered.find((candidate) => candidate.name === BROWSER_AUTOMATION_SKILL);
      if (skill !== undefined) {
        const body = readBody(skill).trim();
        const used = sections.reduce((sum, section) => sum + estimateTokens(section.body), 0);
        if (used + estimateTokens(body) <= SKILL_BODY_TOKEN_BUDGET) {
          sections.push({ name: skill.name, body });
        } else {
          expansion.skipped.push(skill.name);
        }
      }
    }
    return {
      skills: renderSkillSections(sections),
      // The list is only useful when the turn can load a body through the skill tool.
      availableSkills: skillTool
        ? availableSkillsList(
            discovered,
            sections.map((section) => section.name),
          )
        : '',
      unknown: expansion.unknown,
    };
  } catch {
    return { skills: '', availableSkills: '', unknown: [] };
  }
}

/** Inline comments the agent has not been told about yet, bounded for the prompt. */
export const REVIEW_COMMENT_LIMIT = 100;
export const REVIEW_COMMENT_CHARS = 500;
/** Tokens the rendered list may take; the heading and instruction add a few more. */
export const REVIEW_COMMENT_TOKEN_BUDGET = 2000;

interface RenderedReviewComments {
  text: string;
  /** Ids of the comments that made it into `text`, for the delivery stamp. */
  ids: string[];
}

/**
 * Newest first, because the comments the user just wrote are the ones that matter.
 * Comments a previous turn already carried are skipped; they stay open, so the panel
 * can show them as sent rather than resolved. Past the count or token budget the list
 * says how many were left out instead of dropping them silently.
 */
function renderReviewComments(repos: Repos, threadId: string): RenderedReviewComments {
  const open = repos.comments
    .list(threadId)
    .filter((comment) => !comment.resolved && comment.deliveredAt === null)
    .reverse();
  const kept: { id: string; line: string }[] = [];
  for (const comment of open.slice(0, REVIEW_COMMENT_LIMIT)) {
    const body = comment.body.replace(/\s+/g, ' ').trim();
    const clipped =
      body.length <= REVIEW_COMMENT_CHARS ? body : `${body.slice(0, REVIEW_COMMENT_CHARS - 3)}...`;
    kept.push({
      id: comment.id,
      line: `- ${comment.filePath}:${comment.line} (${comment.side}): ${clipped}`,
    });
  }
  let omitted = open.length - kept.length;
  const render = (): string => {
    const lines = kept.map((entry) => entry.line);
    if (omitted > 0) {
      lines.push(`... ${omitted} more comment${omitted === 1 ? '' : 's'} omitted`);
    }
    return lines.join('\n');
  };
  while (kept.length > 0 && estimateTokens(render()) > REVIEW_COMMENT_TOKEN_BUDGET) {
    kept.pop();
    omitted += 1;
  }
  return { text: render(), ids: kept.map((entry) => entry.id) };
}

/** Brain selection for one turn, exported so the runner can record it before assembling. */
export function planBrain(
  repos: Repos,
  input: Pick<PromptPlanInput, 'thread' | 'project' | 'message' | 'settings' | 'now'>,
): BrainAssembly {
  const { thread, project, message, settings } = input;
  return assembleBrain(repos, settings, {
    projectId: project.id,
    threadId: thread.id,
    mode: thread.executionMode,
    message,
    now: input.now ?? new Date(),
  });
}

export function planPrompt(repos: Repos, input: PromptPlanInput): PromptPlan {
  const { thread, project, message, settings } = input;
  const now = input.now ?? new Date();
  const brain = input.brain ?? planBrain(repos, input);

  const skillPlan = planSkills(repos, project.path, message, settings, input.toolOptions);
  const projectRules = loadProjectRules(project.path, message);
  // A remote project has no local root to read, so the mention expansion is skipped and
  // project rules load from the checkout the desktop already has.
  const isRemote = project.machineId !== null;
  // A mention is a file read the model asked for with text, so it resolves inside the
  // turn's worktree and never fails the turn: a refused path is listed without content.
  let mentions = '';
  if (!isRemote) {
    try {
      mentions = expandMentionFiles({
        root: thread.worktreePath ?? project.path,
        message,
        confirmedSecrets: input.confirmedSecrets,
      }).text;
    } catch {
      mentions = '';
    }
  }
  // Only a subagent row makes this a child turn. Council planner, task and review
  // threads also carry a parentThreadId, and they keep the main prompt: they have a
  // conversation, and they are offered the skill tool.
  const subagentChild = subagentChildFor(repos, thread.id);
  const role = subagentChild === undefined ? 'main' : 'child';
  const profile =
    subagentChild === undefined ? undefined : SUBAGENT_TOOL_PROFILES[subagentChild.type];
  const reviewComments = renderReviewComments(repos, thread.id);
  // The environment section reports the machine that executes: the SSH machine for a
  // remote project, this desktop otherwise. A machine row with no recorded platform
  // falls back to Linux, the mainstream VPS.
  const machine =
    project.machineId === null ? undefined : repos.sshMachines.get(project.machineId);
  const assembly = assemblePrompt({
    role,
    capabilities: promptCapabilities(settings, input.toolOptions, profile),
    platform: isRemote
      ? promptPlatform(machine?.platform ?? 'linux')
      : promptPlatform(process.platform),
    ...(isRemote ? { remote: { label: machine?.label ?? project.name } } : {}),
    model: { providerId: thread.providerId, modelId: thread.modelId },
    customInstructions: settings.customInstructions,
    projectRules: projectRules.text,
    reviewComments: reviewComments.text,
    mentions,
    profile: settings.profile,
    responseStyle: settings.responseStyle,
    skills: skillPlan.skills,
    availableSkills: skillPlan.availableSkills,
    brainAlways: renderBrainEntries(brain.slice.always),
    retrievedMemory: renderBrainEntries(brain.slice.retrieved),
    turnContext: {
      date: now.toISOString().slice(0, 10),
      mode: thread.executionMode,
      cwd: thread.worktreePath ?? project.path,
      projectName: project.name,
      brainSlice: '',
    },
    userMessage: message,
  });

  return { assembly, brain, unknownSkills: skillPlan.unknown, reviewCommentIds: reviewComments.ids };
}
