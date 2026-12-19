import fs from 'node:fs';
import path from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { TriagedIssue } from '../agents/triage.js';
import type { Logger } from '../log.js';
import { appendJsonLine, readJson, writeJsonAtomic } from '../state/atomic.js';
import { ISSUE_STEPS } from './steps.js';

export interface SavedCheckpoint {
  key: string;
  issue: TriagedIssue;
  checkpoint: AgentWorkflowCheckpoint;
  savedAt: string;
}

const HISTORY_FILE = 'checkpoints.jsonl';

function fileFor(dir: string, key: string): string {
  return path.join(dir, `${key.replaceAll(/[^A-Za-z0-9._-]/g, '-')}.json`);
}

export function checkpointSaver(
  dir: string,
  issue: TriagedIssue,
  log: Logger,
  now: () => Date = () => new Date(),
): (ck: AgentWorkflowCheckpoint) => void {
  return (ck) => {
    const saved: SavedCheckpoint = {
      key: issue.key,
      issue,
      checkpoint: ck,
      savedAt: now().toISOString(),
    };
    writeJsonAtomic(fileFor(dir, issue.key), saved);
    appendJsonLine(path.join(dir, HISTORY_FILE), {
      key: issue.key,
      savedAt: saved.savedAt,
      phase: ck.phase,
      superstep: ck.superstep,
      completed: ck.completedNodeIds,
      next: ck.nextNodeIds,
    });
    log.log({
      agent: 'manager',
      event: 'checkpoint',
      issue: issue.key,
      step: ck.completedNodeIds.at(-1),
      detail: { superstep: ck.superstep, next: ck.nextNodeIds },
    });
  };
}

function isSaved(value: unknown): value is SavedCheckpoint {
  const v = value as Partial<SavedCheckpoint> | null;
  return typeof v?.key === 'string' && typeof v.savedAt === 'string' && !!v.issue && !!v.checkpoint;
}

function loadSaved(file: string): SavedCheckpoint | undefined {
  try {
    const value = readJson<unknown>(file, undefined);
    return isSaved(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Checkpoint files of runs that did not finish, oldest first. */
export function pendingCheckpoints(dir: string): SavedCheckpoint[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadSaved(path.join(dir, f)))
    .filter((s): s is SavedCheckpoint => s !== undefined && s.checkpoint.phase !== 'finished')
    .sort((a, b) => a.savedAt.localeCompare(b.savedAt));
}

export function describeResume(ck: AgentWorkflowCheckpoint): {
  nextStep: string;
  stepIndex: number;
  total: number;
} {
  const total = ISSUE_STEPS.length;
  const steps: readonly string[] = ISSUE_STEPS;
  const next = ck.nextNodeIds.find((id) => steps.includes(id));
  if (next === undefined) return { nextStep: ck.nextNodeIds[0] ?? 'final', stepIndex: total, total };
  return { nextStep: next, stepIndex: steps.indexOf(next) + 1, total };
}
