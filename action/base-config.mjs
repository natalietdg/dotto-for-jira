// Before the scanner runs: put the base branch's .dotto/config.json in place, so a PR can't narrow what is scanned.
import { useBaseConfig } from './post.mjs';

useBaseConfig(process.env.DOTTO_BASE);
