import {buildMutationUserPrompt} from '../../evals/mutation_v1/tools_schema.mjs';

export const imports=Object.freeze({
  M1:'import tools.arxiv_fetch as mod',
  M2:'import claude_swap.appearance as mod',
  M3:'import auth.ms_token_manager as mod',
  M4:'import graphify.google_workspace as mod',
  M5:'import scripts.corruption_engine as mod',
});

export function authorPrompt(moduleMeta){
  const line=imports[moduleMeta.slotId];
  if(!line)throw new Error('Unknown import route');
  return buildMutationUserPrompt(moduleMeta)+'\nImport target via: '+line+
    '\nDo not copy dynamic loaders. __file__, __spec__ or importlib.util invalidate the suite. Fix all static_warnings before finishing.';
}

export const warningSuffix='; fix before scoring';
export function warningNote(check){
  if(check.ok)return 'static_integrity=OK';
  return 'static_warnings='+check.violations.join(',')+warningSuffix;
}
