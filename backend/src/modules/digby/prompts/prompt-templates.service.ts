/**
 * Saved prompts — persistence (CHAT-9).
 *
 * A personal prompt library: each row is one prompt (name, `/command` slug,
 * body text) owned by ONE user. The composer inserts a prompt's body as plain
 * text when its `/command` is chosen; nothing here renders or executes a body.
 *
 * TENANCY. Every read and write is keyed on the caller's user id, and the
 * ownership test is part of the query itself (`where: { id, userId }`), so a
 * prompt id belonging to someone else behaves exactly like one that does not
 * exist: 404, with no existence leak and no second "is it yours?" read.
 *
 * BOUNDS (PROMPT_LIMITS). Field bounds are validated by the route schema
 * (prompt-templates.routes.ts). The per-user cap is enforced HERE, under a
 * per-user Postgres advisory lock, so two creates racing at 199 cannot both
 * pass the count and settle at 201 (the spend-cap.service.ts idiom: the lock is
 * transaction-scoped, keyed on hashtext of a namespaced user id, so one user's
 * creates serialize and different users never block each other).
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';

export const PROMPT_LIMITS = Object.freeze({
  /** Saved prompts per user. */
  maxPerUser: 200,
  /** Characters in a prompt's display name. */
  nameMax: 80,
  /** Characters in a prompt's body. */
  bodyMax: 20_000,
});

/** The `/command` slug, stored without the slash: 1–32 chars, lowercase letters, digits and hyphens. */
export const PROMPT_COMMAND_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface PromptTemplateDto {
  id: string;
  name: string;
  command: string;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PromptTemplateInput {
  name: string;
  command: string;
  body: string;
}

/** The columns a caller may see — never userId (it is always the caller). */
const PUBLIC_FIELDS = { id: true, name: true, command: true, body: true, createdAt: true, updatedAt: true } as const;

const notFound = () => new AppError(404, 'Prompt not found');

/** A unique (userId, command) violation → 409 naming the clashing command. */
function commandTaken(command: string | undefined) {
  return new AppError(409, command
    ? `You already have a prompt with the command /${command}. Pick another command.`
    : 'You already have a prompt with that command. Pick another command.');
}

/** Every saved prompt of this user, alphabetical by command (the picker's order). */
export async function listPromptTemplates(userId: string): Promise<PromptTemplateDto[]> {
  return prisma.promptTemplate.findMany({
    where: { userId },
    orderBy: [{ command: 'asc' }],
    select: PUBLIC_FIELDS,
    take: PROMPT_LIMITS.maxPerUser,
  });
}

/** One of this user's prompts; 404 when missing or someone else's. */
export async function getPromptTemplate(userId: string, id: string): Promise<PromptTemplateDto> {
  const row = await prisma.promptTemplate.findFirst({ where: { id, userId }, select: PUBLIC_FIELDS });
  if (!row) throw notFound();
  return row;
}

/**
 * Save a new prompt for this user. 400 at the per-user cap, 409 when the user
 * already has a prompt with this command.
 */
export async function createPromptTemplate(userId: string, input: PromptTemplateInput): Promise<PromptTemplateDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      // First statement, deliberately: the count below must be read under it.
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `prompt_templates:${userId}`);
      const count = await tx.promptTemplate.count({ where: { userId } });
      if (count >= PROMPT_LIMITS.maxPerUser) {
        throw new AppError(400, `You can save up to ${PROMPT_LIMITS.maxPerUser} prompts. Delete one to add another.`);
      }
      return tx.promptTemplate.create({
        data: { userId, name: input.name, command: input.command, body: input.body },
        select: PUBLIC_FIELDS,
      });
    });
  } catch (err: any) {
    if (err?.code === 'P2002') throw commandTaken(input.command);
    throw err;
  }
}

/**
 * Edit / rename one of this user's prompts (any subset of name, command,
 * body). Ownership is part of the update's own WHERE, so a stranger's id is a
 * 404 (P2025) without a separate read. 409 when the new command clashes.
 */
export async function updatePromptTemplate(
  userId: string,
  id: string,
  patch: Partial<PromptTemplateInput>,
): Promise<PromptTemplateDto> {
  const data: Partial<PromptTemplateInput> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.command !== undefined) data.command = patch.command;
  if (patch.body !== undefined) data.body = patch.body;
  try {
    return await prisma.promptTemplate.update({ where: { id, userId }, data, select: PUBLIC_FIELDS });
  } catch (err: any) {
    if (err?.code === 'P2025') throw notFound();
    if (err?.code === 'P2002') throw commandTaken(data.command);
    throw err;
  }
}

/** Delete one of this user's prompts; 404 when missing or someone else's. */
export async function deletePromptTemplate(userId: string, id: string): Promise<void> {
  const { count } = await prisma.promptTemplate.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
}
