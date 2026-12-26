/* Edge Function entry point; the logic and its limits are in core.mjs. */
import { createHandler } from './core.mjs';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response>): void;
};

Deno.serve(createHandler({ env: (name) => Deno.env.get(name) }));
