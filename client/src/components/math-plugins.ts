import type { Options } from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';

export const mathRemarkPlugins: NonNullable<Options['remarkPlugins']> = [remarkMath];
export const mathRehypePlugins: NonNullable<Options['rehypePlugins']> = [[rehypeKatex, { strict: false, throwOnError: false }]];
