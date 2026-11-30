// The Action's entry point: always runs the check. post.mjs only exports, so tests can import it without side effects.
import { main } from './post.mjs';

await main();
