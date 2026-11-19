/**
 * Side-effect module: apply MODEL_PROFILE before anything else loads.
 *
 * Every process entrypoint (server.ts, worker.ts, relay.ts) imports this FIRST.
 * Several modules read hosted-vendor API keys into module-level constants the
 * moment they load (utility-llm, rag.service, moonshot.integration), so the
 * sovereign profile must strip those keys before any of them is imported.
 * `./env` runs dotenv first so a key that lives only in a local .env file is
 * stripped too.
 */
import './env';
import { applyModelProfileAtBoot, type ModelProfileBootResult } from './model-profile';

export const MODEL_PROFILE_BOOT: ModelProfileBootResult = applyModelProfileAtBoot();
