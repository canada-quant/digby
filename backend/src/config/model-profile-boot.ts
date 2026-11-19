/**
 * Side-effect module: apply MODEL_PROFILE before anything else loads.
 *
 * Every process entrypoint (server.ts, worker.ts, relay.ts and the CLI scripts
 * under src/scripts) imports this FIRST. Several modules read hosted-vendor API
 * keys into module-level constants the moment they load (utility-llm,
 * rag.service, moonshot.integration), so the sovereign profile must strip those
 * keys before any of them is imported.
 *
 * dotenv runs first so a key that lives only in a local .env file is stripped
 * too. This deliberately does NOT import ./env: that module validates and
 * snapshots the environment into its exported `env` object (and exits without
 * DATABASE_URL), and the snapshot must be taken AFTER the strip.
 */
import dotenv from 'dotenv';
import { applyModelProfileAtBoot, type ModelProfileBootResult } from './model-profile';

dotenv.config();

export const MODEL_PROFILE_BOOT: ModelProfileBootResult = applyModelProfileAtBoot();
