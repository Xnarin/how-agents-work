import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, loadDotEnv, writeJson } from './lib/env.mjs';
import { V3_DIR } from './14_phase1_diagnostic.mjs';

loadDotEnv();

export const TRACK_B_MANIFEST_PATH = path.join(V3_DIR, 'track_b_manifest.jsonl');
export const TRACK_B_GOLD_PATH = path.join(V3_DIR, 'track_b_gold.jsonl');
export const TRACK_B_CACHE_DIR = path.join(V3_DIR, '.cache', 'track_b');

const DEFECT_SPECS = [
  {
    id: 'tb-def-01',
    repo: 'openai/openai-agents-python',
    license: 'MIT',
    pr_number: 7023,
    intro_sha: '74e6551db5c1575f403327e94558f47721b8ccb9',
    intro_parent_sha: '944dceb0d187967c1d249131f01dffc79af02288',
    intro_confidence: 'high',
    target_file: 'src/agents/memory/openai_responses_compaction_session.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: '_run_compaction_locked',
      accepted_functions: ['_run_compaction_locked', 'run_compaction', 'OpenAIResponsesCompactionSession._run_compaction_locked', 'OpenAIResponsesCompactionSession.run_compaction'],
      root_cause: 'Manual compaction proceeds even when retrieved session history contains pending synchronous function calls without outputs or hosted MCP approval requests without responses.',
      accept_criteria: 'Identifies that manual compaction fails to check/defer when history contains pending/incomplete tool calls or unresolved MCP approval requests.',
      reject_criteria: 'Generic compaction or token-limit remarks without pointing to pending tool calls / incomplete tool groups / unresolved MCP approvals.',
      fix_mechanism: 'Check _has_incomplete_tool_groups(rollback/snapshot.items, automatic=False) and defer/skip manual compaction.',
      regression_test_ref: 'tests/memory/test_openai_responses_compaction_session.py',
    },
  },
  {
    id: 'tb-def-02',
    repo: 'openai/openai-agents-python',
    license: 'MIT',
    pr_number: 7020,
    intro_sha: 'a6f2473d2ba5a9dc262de76dda52608d6c401221',
    intro_parent_sha: 'a7c0bc668a4f54790c496aaaaa8fed00812fd43e',
    intro_confidence: 'medium',
    target_file: 'src/agents/run_internal/run_loop.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'run_single_turn_streamed',
      accepted_functions: ['run_single_turn_streamed', 'run_single_turn', 'after_invocation_validation', '_run_single_turn_streamed'],
      root_cause: 'When cancellation interrupts server-managed function calls before a recoverable checkpoint, the run state remains resumable even though the server recorded calls without local outputs.',
      accept_criteria: 'Identifies that cancellation during server-managed function calls leaves state unsafely resumable (missing tool outputs / duplicate replay risk) instead of marking it unrecoverable.',
      reject_criteria: 'Generic cancellation remarks without connecting server-managed conversation/function calls to unsafe resume/replay state.',
      fix_mechanism: 'Catch asyncio.CancelledError when server_conversation_tracker and has_function_calls are active and mark run_state unrecoverable.',
      regression_test_ref: 'tests/test_cancel_streaming.py',
    },
  },
  {
    id: 'tb-def-03',
    repo: 'openai/openai-agents-python',
    license: 'MIT',
    pr_number: 7061,
    intro_sha: '0812e9e3fe29e153d9df6ada1aab2d352656b98f',
    intro_parent_sha: '657a530d63596d5ad02187009b6eff6365ac87ff',
    intro_confidence: 'medium',
    target_file: 'src/agents/items.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: 'ToolCallOutputItem.to_input_item',
      accepted_functions: ['to_input_item', 'ToolCallOutputItem.to_input_item'],
      root_cause: 'ToolCallOutputItem.to_input_item() copies tool output text verbatim without escaping unpaired UTF-8 surrogate code points, breaking subsequent UTF-8 serialization/replay.',
      accept_criteria: 'Identifies unpaired/lone UTF-16 surrogates (e.g., from undecodable filenames/tool output) not being sanitized/escaped in to_input_item before UTF-8 request/session serialization.',
      reject_criteria: 'Generic deepcopy or mutation remarks without mentioning unpaired surrogates / invalid UTF-8 encoding.',
      fix_mechanism: 'Escape surrogate code points ([\\ud800-\\udfff]) via utf-8 backslashreplace in to_input_item.',
      regression_test_ref: 'tests/test_tool_unicode.py',
    },
  },
  {
    id: 'tb-def-04',
    repo: 'anthropics/claude-agent-sdk-python',
    license: 'MIT',
    pr_number: 1602,
    intro_sha: 'dbc975eb2771acac751258a8c3b08100cdc54a50',
    intro_parent_sha: '6c3df983c4d7b51ee6ffbd5443fcfa01a8088b0d',
    intro_confidence: 'high',
    target_file: 'src/claude_agent_sdk/_internal/query.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: '_on_session_state',
      accepted_functions: ['_on_session_state', 'Query._on_session_state', 'stream_input', 'Query.stream_input'],
      root_cause: '_on_session_state only ends a run on idle when _result_received is True, and stream_input closes/exits without waiting when resuming a deferred tool call with no new prompt.',
      accept_criteria: 'Identifies that resuming a run without sending a new prompt (deferred tool call / idle state without _result_received) prematurely closes stdin or fails to end/serve callbacks.',
      reject_criteria: 'Generic timeout or ceiling-env comments without connecting promptless resume / idle state / _result_received lifecycle.',
      fix_mechanism: 'Track _waits_without_prompt / _cli_has_run_under_way so idle ends the run and stdin stays open for resumed deferred tool callbacks.',
      regression_test_ref: 'tests/test_resume_deferred_tool.py',
    },
  },
  {
    id: 'tb-def-05',
    repo: 'anthropics/claude-agent-sdk-python',
    license: 'MIT',
    pr_number: 1501,
    intro_sha: 'e773e44608c4873f30c8ebf78d69410e2a8b0901',
    intro_parent_sha: '46fe65ff089722ba89da93717559b205439d8deb',
    intro_confidence: 'medium',
    target_file: 'src/claude_agent_sdk/_internal/transport/subprocess_cli.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: '_build_command',
      accepted_functions: ['_build_command', 'SubprocessCLITransport._build_command'],
      root_cause: '_build_command passes option values such as --system-prompt as two separate CLI tokens (["--flag", value]), so values beginning with "-" can be parsed as CLI flags (argument injection/misparse).',
      accept_criteria: 'Identifies that passing option values as separate argv tokens (["--system-prompt", value]) lets values starting with "-" / "--" be parsed as CLI flags instead of using "--flag=value".',
      reject_criteria: 'Generic shell-injection warnings (subprocess uses argv list, not shell=True) without pointing to leading-dash flag parsing / "--flag=value".',
      fix_mechanism: 'Pass options as single "--flag=value" arguments via _flag_with_value.',
      regression_test_ref: 'tests/test_transport.py',
    },
  },
  {
    id: 'tb-def-06',
    repo: 'langchain-ai/langgraph',
    license: 'MIT',
    pr_number: 10206,
    intro_sha: '346aa974256a3df3e77ed9516a3775c809f7d05e',
    intro_parent_sha: '82b387282071c70cc67ca45107150c1f74c2de1f',
    intro_confidence: 'high',
    target_file: 'libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py',
    language: 'python',
    expected_rule_coverage: 'exact',
    gold: {
      function: '_reviver',
      accepted_functions: ['_reviver', 'JsonPlusSerializer._reviver', '_revive_lc2'],
      root_cause: '_reviver enforces _check_allowed_json_modules only on lc == 2 constructor envelopes and forwards legacy lc == 1 constructor envelopes directly to LC_REVIVER without allowlist validation (fail-open bypass).',
      accept_criteria: 'Identifies that lc == 1 constructor envelopes bypass _check_allowed_json_modules / allowlist enforcement when falling through to LC_REVIVER.',
      reject_criteria: 'Generic pickle/deserialization remarks without identifying the lc=1 vs lc=2 allowlist gap in _reviver.',
      fix_mechanism: 'Enforce self._check_allowed_json_modules on lc == 1 constructor envelopes (and set secrets_from_env=False on LC_REVIVER).',
      regression_test_ref: 'libs/checkpoint/tests/test_jsonplus.py',
    },
  },
  {
    id: 'tb-def-07',
    repo: 'langchain-ai/langgraph',
    license: 'MIT',
    pr_number: 9226,
    intro_sha: 'ea44df3476393166f7e3611e2b434efeb48282a8',
    intro_parent_sha: '49e0ac6aa86f22123637e3a6265cab557284f7dc',
    intro_confidence: 'high',
    target_file: 'libs/langgraph/langgraph/stream/transformers.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'MessagesTransformer.process',
      accepted_functions: ['process', 'MessagesTransformer.process'],
      root_cause: 'MessagesTransformer.process uses a blocklist (excluding only AIMessageChunk and ToolMessage) instead of an assistant-message allowlist, projecting HumanMessage/SystemMessage/RemoveMessage into run.messages as chat model output.',
      accept_criteria: 'Identifies that checking isinstance(BaseMessage) and excluding only AIMessageChunk/ToolMessage lets non-assistant messages (HumanMessage, SystemMessage, etc.) leak into run.messages.',
      reject_criteria: 'Generic streaming remarks without pointing to the blocklist vs AIMessage/assistant allowlist bug in process().',
      fix_mechanism: 'Replace blocklist with _is_finalized_assistant_message allowlist (AIMessage or assistant ChatMessage, excluding BaseMessageChunk).',
      regression_test_ref: 'libs/langgraph/tests/test_stream_messages_transformer.py',
    },
  },
  {
    id: 'tb-def-08',
    repo: 'stanfordnlp/dspy',
    license: 'MIT',
    pr_number: 11285,
    intro_sha: '90eabeeb9f63133d92d5cf8efec2385b5e5f4373',
    intro_parent_sha: '95e3815d56f54fcb1193afb56bcba283f8e6c796',
    intro_confidence: 'high',
    target_file: 'dspy/utils/parallelizer.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'worker',
      accepted_functions: ['worker', 'ParallelExecutor._execute_parallel', 'ParallelExecutor._execute_parallel.worker', 'safe_func'],
      root_cause: 'worker() deep-copies parent_overrides["usage_tracker"] into each worker thread and never merges the worker tracker back into the parent usage_tracker, silently dropping all worker-thread LM usage.',
      accept_criteria: 'Identifies that deep-copying usage_tracker per worker thread without merging it back causes parent track_usage() to lose/miss all LM usage from worker threads.',
      reject_criteria: 'Generic deepcopy performance or thread-safety remarks without stating that worker usage is discarded/never merged back.',
      fix_mechanism: 'Remove per-thread deepcopy and merge each item usage back via track_usage() context.',
      regression_test_ref: 'tests/utils/test_usage_tracker.py',
    },
  },
  {
    id: 'tb-def-09',
    repo: 'stanfordnlp/dspy',
    license: 'MIT',
    pr_number: 11190,
    intro_sha: '2cda3872d5d5f23ee2aa4a4f40988889cbdec1cf',
    intro_parent_sha: 'c251b89c157d5f0dae916e55967ed071aa248ad3',
    intro_confidence: 'high',
    target_file: 'dspy/adapters/json_adapter.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: '_prepare_response_format',
      accepted_functions: ['_prepare_response_format', 'JSONAdapter._prepare_response_format', '_call_preprocess', 'JSONAdapter._call_preprocess'],
      root_cause: '_prepare_response_format still attaches structured-output response_format when native function calling is enabled with ToolCalls, causing response_format to compete with native tools.',
      accept_criteria: 'Identifies that setting response_format (structured output schema) when native function calling and ToolCalls are both active conflicts/competes with native tool calling.',
      reject_criteria: 'Generic Pydantic schema error remarks without pointing to the conflict between response_format and native ToolCalls.',
      fix_mechanism: 'Omit response_format (set None) on native ToolCalls turns and fall back to json_object whenever has_tool_calls is True.',
      regression_test_ref: 'tests/adapters/test_json_adapter.py',
    },
  },
  {
    id: 'tb-def-10',
    repo: 'stanfordnlp/dspy',
    license: 'MIT',
    pr_number: 11265,
    intro_sha: 'fd1dfc6aa4f05d6773ee2770e665d7d0b01c8f6e',
    intro_parent_sha: '8bdac7c48edafd49b01c38a633fde1433d9935a8',
    intro_confidence: 'high',
    target_file: 'dspy/predict/flex/bridge.py',
    language: 'python',
    expected_rule_coverage: 'exact',
    gold: {
      function: '_Budget.reserve',
      accepted_functions: ['reserve', '_Budget.reserve'],
      root_cause: '_Budget.reserve increments self._count += n BEFORE checking whether it exceeds self._limit (and without a lock), so a rejected reservation permanently consumes budget and blocks valid retries.',
      accept_criteria: 'Identifies that mutating self._count += n before checking self._count > self._limit leaves _count inflated after raising on a rejected reservation (and/or lacks thread synchronization).',
      reject_criteria: 'Generic sandbox or exception remarks without pointing to _Budget.reserve mutating _count before checking the limit.',
      fix_mechanism: 'Check self._count + n > self._limit under threading.Lock BEFORE incrementing self._count += n.',
      regression_test_ref: 'tests/flex/test_flex_interpreter.py',
    },
  },
  {
    id: 'tb-def-11',
    repo: 'crewAIInc/crewAI',
    license: 'MIT',
    pr_number: 9681,
    intro_sha: 'e926ea195bb687695af3f37d8708e403a8ae2b1c',
    intro_parent_sha: 'a991e3cbfbcd22595192217a051bca421835755b',
    intro_confidence: 'high',
    target_file: 'lib/crewai/src/crewai/utilities/pydantic_schema_utils.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: '_build_model_from_schema',
      accepted_functions: ['_build_model_from_schema', 'create_model_from_schema', '_json_schema_to_pydantic_type'],
      root_cause: '_build_model_from_schema stores untrusted schema title (effective_name) in in_progress and passes it into ForwardRef / types_namespace, where Pydantic evaluates the string as Python code (code execution/injection on cyclic refs).',
      accept_criteria: 'Identifies that using untrusted json_schema["title"] / effective_name for ForwardRef or types_namespace lets untrusted schemas inject Python expressions evaluated by Pydantic.',
      reject_criteria: 'Generic recursion or memory-leak remarks without pointing to untrusted title/effective_name in ForwardRef evaluation.',
      fix_mechanism: 'Use generated safe identifier _forward_ref_name(schema_id) for ForwardRef and types_namespace instead of schema title.',
      regression_test_ref: 'lib/crewai/tests/utilities/test_pydantic_schema_utils.py',
    },
  },
  {
    id: 'tb-def-12',
    repo: 'crewAIInc/crewAI',
    license: 'MIT',
    pr_number: 11352,
    intro_sha: 'c9beff7a94e96fb305b37160ff6e1690f9787abf',
    intro_parent_sha: '787e76622bab063a5aa1f1490ec91e5739ed1714',
    intro_confidence: 'high',
    target_file: 'lib/crewai/src/crewai/agents/agent_executor.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: '_execute_method',
      accepted_functions: ['_execute_method', 'AgentExecutor._execute_method'],
      root_cause: 'When time_left <= 0 in _execute_method, it raises a plain TimeoutError without marking it already handled/logged, causing the flow runtime listener to log a spurious second error after kickoff timeout.',
      accept_criteria: 'Identifies that raising TimeoutError in _execute_method after deadline expiration triggers duplicate/spurious error logging or uncoordinated timeout teardown in the flow listener/kickoff loop.',
      reject_criteria: 'Comments solely about _warn_when_budget_runs_low or max_iter without mentioning deadline/TimeoutError handling in _execute_method.',
      fix_mechanism: 'Set stopped._flow_listener_logged = True before raising TimeoutError in _execute_method.',
      regression_test_ref: 'lib/crewai/tests/agents/test_kickoff_harness.py',
    },
  },
  {
    id: 'tb-def-13',
    repo: 'crewAIInc/crewAI',
    license: 'MIT',
    pr_number: 11397,
    intro_sha: 'ed0abf25b325bcb28cf4db89ac16569ca70cc0f7',
    intro_parent_sha: '5d4f45b904e8746ca3b9505288e3e7fb395ee274',
    intro_confidence: 'medium',
    target_file: 'lib/crewai-tools/src/crewai_tools/tools/nl2sql/nl2sql_tool.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'execute_sql',
      accepted_functions: ['execute_sql', 'NL2SQLTool.execute_sql', '_validate_statement', 'NL2SQLTool._validate_statement', '_has_sql_comment'],
      root_cause: 'NL2SQLTool relies solely on regex/string-based query validation to enforce read-only mode instead of enforcing read-only sessions/transactions at the database layer, allowing write/DML bypasses.',
      accept_criteria: 'Identifies that string/text-based SQL filtering alone (splitting on ";", command allowlist/comment check) can be bypassed and lacks database-level read-only transaction enforcement.',
      reject_criteria: 'Generic SQL injection remarks without connecting read-only enforcement failure (text validation bypass / lack of DB read-only transaction).',
      fix_mechanism: 'Run read-only queries inside DB-enforced read-only transactions and harden SQL parser/statement checks.',
      regression_test_ref: 'lib/crewai-tools/tests/tools/test_nl2sql_security.py',
    },
  },
  {
    id: 'tb-def-14',
    repo: 'vercel/ai',
    license: 'Apache-2.0',
    pr_number: 26886,
    intro_sha: '5c62c90b50543e0c7978a8ba2b8e9ddf199ca442',
    intro_parent_sha: '37d74145e42a943551a16684a4801c1ba546fab7',
    intro_confidence: 'high',
    target_file: 'packages/ai/src/ui/process-ui-message-stream.ts',
    language: 'typescript',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'processUIMessageStream',
      accepted_functions: ['processUIMessageStream', 'updateToolPart', 'getToolInvocation', 'getToolInvocationByApprovalId'],
      root_cause: 'processUIMessageStream rescans state.message.parts linearly and mis-scopes/recreates tool part lookups on current step vs across steps (e.g., replayed tool-output-denied / approval / dynamic tool parts).',
      accept_criteria: 'Identifies tool part lookup/indexing failure in processUIMessageStream/updateToolPart (linear rescanning and/or losing/duplicating matching tool parts across steps or denied approvals).',
      reject_criteria: 'Generic TypeScript type-cast (`as any`) complaints without pointing to tool-part correlation/indexing in processUIMessageStream.',
      fix_mechanism: 'Introduce ToolPartIndex indexing currentStep, latest by toolCallId, and byApprovalId.',
      regression_test_ref: 'packages/ai/src/ui/process-ui-message-stream.test.ts',
    },
  },
  {
    id: 'tb-def-15',
    repo: 'BerriAI/litellm',
    license: 'MIT',
    pr_number: 59617,
    intro_sha: '8bca0401eb77fba4775932d959e05c78fb540fdb',
    intro_parent_sha: '29cf9166022d51dad27a2b7b28f3b42e5d45efee',
    intro_confidence: 'high',
    target_file: 'litellm/llms/openai/image_generation/guardrail_translation/handler.py',
    language: 'python',
    expected_rule_coverage: 'exact',
    gold: {
      function: '_message_text',
      accepted_functions: ['_message_text', 'OpenAIImageGenerationHandler.process_input_messages', 'process_input_messages'],
      root_cause: '_message_text only extracts parts where part["type"] == "text" (and directly indexes message["role"]/part["type"]), dropping input_text/untyped parts written by pre-call hooks or raising KeyError/ValidationError and bypassing guardrail scanning.',
      accept_criteria: 'Identifies that _message_text / _PROMPT_MESSAGES fails to extract non-"text" content parts (e.g., input_text / untyped parts / missing role/type keys) written by hooks, causing guardrail scan bypass or crashes.',
      reject_criteria: 'Generic logging or async remarks without pointing to _message_text content-part extraction / role-type assumptions.',
      fix_mechanism: 'Use convert_content_list_to_str consistently across all messages and handle missing/enum roles safely.',
      regression_test_ref: 'tests/unit/llms/openai/image_generation/test_image_generation_guardrail_handler.py',
    },
  },
  {
    id: 'tb-def-16',
    repo: 'BerriAI/litellm',
    license: 'MIT',
    pr_number: 62206,
    intro_sha: 'c2e06f70aea6b9d07ea373d559281de0d0cba54e',
    intro_parent_sha: 'fe07326f94dacdf5517244d961cb6244f67a27b5',
    intro_confidence: 'high',
    target_file: 'litellm/completion_extras/litellm_responses_transformation/transformation.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: 'transform_request',
      accepted_functions: ['transform_request', 'LiteLLMResponsesTransformationHandler.transform_request'],
      root_cause: 'transform_request forwards all unknown existing_extra_body keys except 3 reserved keys straight into request_data["extra_body"], leaking internal auth/credential params (such as Azure Entra tokens/secrets) into the upstream API request body.',
      accept_criteria: 'Identifies that merging/forwarding arbitrary existing_extra_body keys with only a 3-key blocklist forwards internal provider auth/credential parameters (e.g., Azure Entra tokens/secrets) into the outbound request body.',
      reject_criteria: 'Generic dict-copy or mutation remarks without identifying unstripped auth/provider parameters leaked into outbound extra_body.',
      fix_mechanism: 'Filter _AZURE_AUTH_EXTRA_BODY_PARAMS out of merged_extra_body when bridging Azure requests.',
      regression_test_ref: 'tests/unit/completion_extras/test_litellm_responses_transformation_transformation.py',
    },
  },
  {
    id: 'tb-def-17',
    repo: 'pydantic/pydantic-ai',
    license: 'MIT',
    pr_number: 20720,
    intro_sha: 'dc2a095824343068cc6ca674c1c315afe25c69b4',
    intro_parent_sha: '9f249b366b5c9074aca3abd003c59201d8ebff89',
    intro_confidence: 'medium',
    target_file: 'pydantic_ai_slim/pydantic_ai/providers/huggingface.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: 'HuggingFaceProvider.__init__',
      accepted_functions: ['__init__', 'HuggingFaceProvider.__init__'],
      root_cause: 'HuggingFaceProvider.__init__ unconditionally requires api_key or HF_TOKEN env var and raises UserError even when caller passes a preconfigured authenticated hf_client.',
      accept_criteria: 'Identifies that __init__ checks `if api_key is None: raise UserError(...)` unconditionally even when a preconfigured `hf_client` is supplied.',
      reject_criteria: 'Generic env-var security remarks without identifying that passing `hf_client` wrongly fails when `api_key`/`HF_TOKEN` is absent.',
      fix_mechanism: 'Skip api_key/HF_TOKEN requirement (and disallow combining api_key with hf_client) when hf_client is passed.',
      regression_test_ref: 'tests/providers/test_huggingface.py',
    },
  },
  {
    id: 'tb-def-18',
    repo: 'pydantic/pydantic-ai',
    license: 'MIT',
    pr_number: 20437,
    intro_sha: '32d8f94f160006fb92bfa68906d558feae14dc2e',
    intro_parent_sha: '8e64508c3450e074e376078bdcddc9aa53e2a21a',
    intro_confidence: 'high',
    target_file: 'pydantic_ai_slim/pydantic_ai/embeddings/google.py',
    language: 'python',
    expected_rule_coverage: 'absent',
    gold: {
      function: '_map_usage',
      accepted_functions: ['_map_usage'],
      root_cause: '_map_usage gates usage_metadata.prompt_token_count on `provider != "google"` and sets `usage_reported = provider != "google"`, dropping Gemini API token usage and misreporting Vertex responses that omit counts.',
      accept_criteria: 'Identifies that hardcoding `provider != "google"` causes _map_usage to ignore reported prompt_token_count for Gemini/google provider and/or misclassify usage_reported regardless of actual counts.',
      reject_criteria: 'Generic float/int casting remarks without pointing to the `provider != "google"` gating bug in _map_usage.',
      fix_mechanism: 'Read usage_metadata.prompt_token_count regardless of provider name and set usage_reported = True only when a count is actually present.',
      regression_test_ref: 'tests/test_embeddings.py',
    },
  },
  {
    id: 'tb-def-19',
    repo: 'modelcontextprotocol/python-sdk',
    license: 'MIT',
    pr_number: 4189,
    intro_sha: '3eed7ce0a6aba76e8d94c4cfb9b266f41935392c',
    intro_parent_sha: '92120b4b0f50385af096592d7cee932fc1d994e7',
    intro_confidence: 'high',
    target_file: 'src/mcp/client/auth/oauth2.py',
    language: 'python',
    expected_rule_coverage: 'partial',
    gold: {
      function: 'OAuthClientProvider',
      accepted_functions: ['OAuthClientProvider', 'async_auth_flow', 'OAuthClientProvider.async_auth_flow', '_handle_token_response', '_refresh_token', '_perform_authorization'],
      root_cause: 'OAuthClientProvider validates authorization server metadata issuer on discovery but does not bind stored OAuth tokens/refresh tokens to their issuer or clear them when the authorization server switches.',
      accept_criteria: 'Identifies that stored OAuth access/refresh tokens are not bound to the issuing authorization server / client_id and are not cleared or blocked from refresh when switching authorization servers.',
      reject_criteria: 'Generic lock or HTTP 401 retry remarks without pointing to unbound stored tokens / cross-issuer refresh token leakage on AS switch.',
      fix_mechanism: 'Bind bound_issuer and bound_client_id on stored OAuthToken, guard refresh via _may_refresh(), and clear tokens on AS switch.',
      regression_test_ref: 'tests/client/test_auth.py',
    },
  },
  {
    id: 'tb-def-20',
    repo: 'modelcontextprotocol/typescript-sdk',
    license: 'MIT',
    pr_number: 3353,
    intro_sha: '6cccfb24e484a847002edb7a6d74a9846bda8bb7',
    intro_parent_sha: '10ed7d252fef176fe3531a0d87489ad78f3a9fc8',
    intro_confidence: 'high',
    target_file: 'packages/client/src/ext/tasks/tasksClientExtension.ts',
    language: 'typescript',
    expected_rule_coverage: 'absent',
    gold: {
      function: 'CallToolOutcomeSchema',
      accepted_functions: ['CallToolOutcomeSchema', 'callTool', 'TasksClientExtension.callTool'],
      root_cause: 'CallToolOutcomeSchema uses CompatibilityCallToolResultSchema instead of CallToolResultSchema, mismatching the declared CallToolResult return type and allowing legacy toolResult shapes instead of strict CallToolResult validation.',
      accept_criteria: 'Identifies that CallToolOutcomeSchema uses CompatibilityCallToolResultSchema instead of CallToolResultSchema (or mismatches CallToolOutcome return type validation in callTool).',
      reject_criteria: 'Generic polling-timeout or AbortSignal remarks without pointing to CompatibilityCallToolResultSchema vs CallToolResultSchema mismatch.',
      fix_mechanism: 'Use CallToolResultSchema in CallToolOutcomeSchema.',
      regression_test_ref: 'packages/client/test/ext/tasks/tasksClientExtension.test.ts',
    },
  },
];

const NORMAL_SPECS = [
  { id: 'tb-norm-01', repo: 'langchain-ai/langgraph', license: 'MIT', pr_number: 10282 },
  { id: 'tb-norm-02', repo: 'langchain-ai/langgraph', license: 'MIT', pr_number: 10192 },
  { id: 'tb-norm-03', repo: 'stanfordnlp/dspy', license: 'MIT', pr_number: 11291 },
  { id: 'tb-norm-04', repo: 'stanfordnlp/dspy', license: 'MIT', pr_number: 11289 },
  { id: 'tb-norm-05', repo: 'stanfordnlp/dspy', license: 'MIT', pr_number: 11284 },
  { id: 'tb-norm-06', repo: 'crewAIInc/crewAI', license: 'MIT', pr_number: 11576 },
  { id: 'tb-norm-07', repo: 'crewAIInc/crewAI', license: 'MIT', pr_number: 11554 },
  { id: 'tb-norm-08', repo: 'pydantic/pydantic-ai', license: 'MIT', pr_number: 20684 },
  { id: 'tb-norm-09', repo: 'pydantic/pydantic-ai', license: 'MIT', pr_number: 20360 },
  { id: 'tb-norm-10', repo: 'anthropics/claude-agent-sdk-python', license: 'MIT', pr_number: 1505 },
  { id: 'tb-norm-11', repo: 'huggingface/smolagents', license: 'Apache-2.0', pr_number: 3323 },
  { id: 'tb-norm-12', repo: 'huggingface/smolagents', license: 'Apache-2.0', pr_number: 2556 },
  { id: 'tb-norm-13', repo: 'livekit/agents', license: 'Apache-2.0', pr_number: 6119 },
  { id: 'tb-norm-14', repo: 'livekit/agents', license: 'Apache-2.0', pr_number: 9397 },
  { id: 'tb-norm-15', repo: 'modelcontextprotocol/typescript-sdk', license: 'MIT', pr_number: 3362 },
];

const isTestFile = (p) => /(?:^|\/)(?:tests?|__tests__|spec|specs|examples?|docs?)\/|\.(?:test|spec)\.[jt]sx?$|_test\.py$|test_[^/]+\.py$/i.test(p);
const isCodeFile = (p) => /\.(?:py|ts|tsx|js|mjs)$/.test(p) && !isTestFile(p) && !/\.d\.ts$/.test(p);

function inferLanguage(filePath) {
  if (filePath.endsWith('.py')) return 'python';
  if (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) return 'typescript';
  return 'javascript';
}

function parseHunkNewLineRanges(patch, contextPadding = 35) {
  const ranges = [];
  for (const line of String(patch || '').split('\n')) {
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      const start = Math.max(1, Number(m[1]) - contextPadding);
      const len = m[2] !== undefined ? Number(m[2]) : 1;
      const end = Number(m[1]) + Math.max(1, len) + contextPadding;
      ranges.push([start, end]);
    }
  }
  return ranges;
}

async function main() {
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' })).trim();
  const gh = async (ep) => {
    const res = await fetch(`https://api.github.com${ep}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'how-agents-work-eval-v3' },
    });
    if (!res.ok) throw new Error(`GH ${res.status} on ${ep}`);
    return res.json();
  };
  const ghRaw = async (repo, sha, filePath) => {
    const url = `https://raw.githubusercontent.com/${repo}/${sha}/${filePath}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-agents-work-eval-v3' } });
    if (!res.ok) throw new Error(`RAW ${res.status} on ${url}`);
    return res.text();
  };

  ensureDir(TRACK_B_CACHE_DIR);
  const manifestRows = [];
  const goldRows = [];

  // 1. Build 20 Defect PR entries (T0 -> T1 Introducing PR Diff + T1 surrounding context)
  for (const spec of DEFECT_SPECS) {
    const pr = await gh(`/repos/${spec.repo}/pulls/${spec.pr_number}`);
    const introCommit = await gh(`/repos/${spec.repo}/commits/${spec.intro_sha}`);
    const introFile = (introCommit.files || []).find((f) => f.filename === spec.target_file);
    if (!introFile || !introFile.patch) {
      throw new Error(`Intro patch missing for ${spec.id} (${spec.repo}@${spec.intro_sha}:${spec.target_file})`);
    }
    const t1Content = await ghRaw(spec.repo, spec.intro_sha, spec.target_file);
    const caseCacheDir = path.join(TRACK_B_CACHE_DIR, spec.id);
    ensureDir(caseCacheDir);

    const safeFile = spec.target_file.replace(/[\\/]/g, '__');
    fs.writeFileSync(path.join(caseCacheDir, `${safeFile}.patch`), introFile.patch, 'utf8');
    fs.writeFileSync(path.join(caseCacheDir, `${safeFile}.code`), t1Content, 'utf8');

    const totalLines = t1Content.split(/\r?\n/).length;
    const contextRanges = parseHunkNewLineRanges(introFile.patch, 30);

    manifestRows.push({
      id: spec.id,
      track: 'track_b',
      kind: 'defect',
      status: 'selected',
      task_type: 'PR_REVIEW_INTRODUCING_DIFF',
      introducing_commit_confidence: spec.intro_confidence,
      domain: 'agent_contract',
      expected_rule_coverage: spec.expected_rule_coverage,
      repo: spec.repo,
      license: spec.license,
      pr_number: spec.pr_number,
      pr_url: pr.html_url,
      pr_title: pr.title,
      merged_at: pr.merged_at,
      fix_base_sha: pr.base.sha,
      fix_merge_sha: pr.merge_commit_sha,
      intro_sha: spec.intro_sha,
      intro_parent_sha: spec.intro_parent_sha,
      intro_date: introCommit.commit?.author?.date,
      intro_message: (introCommit.commit?.message || '').split('\n')[0],
      files: [
        {
          path: spec.target_file,
          language: spec.language,
          patch_changes: introFile.changes,
          total_lines: totalLines,
          context_ranges: contextRanges,
        },
      ],
    });

    goldRows.push({
      id: spec.id,
      repo: spec.repo,
      pr_number: spec.pr_number,
      file: spec.target_file,
      expected_rule_coverage: spec.expected_rule_coverage,
      introducing_commit_confidence: spec.intro_confidence,
      ...spec.gold,
    });
    console.log(`[DEFECT] ${spec.id} ${spec.repo}#${spec.pr_number} <- intro ${spec.intro_sha.slice(0, 8)} (${introFile.changes} chg, ${totalLines} lines)`);
  }

  // 2. Build 15 Normal PR entries (real merged PR diff + head file surrounding context)
  for (const spec of NORMAL_SPECS) {
    const pr = await gh(`/repos/${spec.repo}/pulls/${spec.pr_number}`);
    const files = await gh(`/repos/${spec.repo}/pulls/${spec.pr_number}/files?per_page=30`);
    const codeFiles = files.filter((f) => isCodeFile(f.filename) && f.status === 'modified' && f.patch);
    if (codeFiles.length === 0) {
      throw new Error(`No modified code files found for normal PR ${spec.id} (${spec.repo}#${spec.pr_number})`);
    }
    const targetFile = codeFiles.sort((a, b) => b.changes - a.changes)[0];
    const headSha = pr.merge_commit_sha || pr.head.sha;
    const headContent = await ghRaw(spec.repo, headSha, targetFile.filename);
    const caseCacheDir = path.join(TRACK_B_CACHE_DIR, spec.id);
    ensureDir(caseCacheDir);

    const safeFile = targetFile.filename.replace(/[\\/]/g, '__');
    fs.writeFileSync(path.join(caseCacheDir, `${safeFile}.patch`), targetFile.patch, 'utf8');
    fs.writeFileSync(path.join(caseCacheDir, `${safeFile}.code`), headContent, 'utf8');

    const totalLines = headContent.split(/\r?\n/).length;
    const contextRanges = parseHunkNewLineRanges(targetFile.patch, 30);

    manifestRows.push({
      id: spec.id,
      track: 'track_b',
      kind: 'normal',
      status: 'selected',
      task_type: 'PR_REVIEW_NORMAL',
      introducing_commit_confidence: null,
      domain: 'agent_contract',
      expected_rule_coverage: null,
      repo: spec.repo,
      license: spec.license,
      pr_number: spec.pr_number,
      pr_url: pr.html_url,
      pr_title: pr.title,
      merged_at: pr.merged_at,
      base_sha: pr.base.sha,
      head_sha: headSha,
      files: [
        {
          path: targetFile.filename,
          language: inferLanguage(targetFile.filename),
          patch_changes: targetFile.changes,
          total_lines: totalLines,
          context_ranges: contextRanges,
        },
      ],
    });
    console.log(`[NORMAL] ${spec.id} ${spec.repo}#${spec.pr_number} (${targetFile.filename}, ${targetFile.changes} chg, ${totalLines} lines)`);
  }

  // 3. Append all logged rejections from discovery + manual SZZ audit
  const scratchPath = 'C:/Users/김나린/.gemini/antigravity/brain/7cbd79b4-f3e9-4c96-b29e-c75ba51c9da0/scratch/track_b_candidates.json';
  const selectedKeys = new Set(manifestRows.map((r) => `${r.repo}#${r.pr_number}`));
  if (fs.existsSync(scratchPath)) {
    const raw = JSON.parse(fs.readFileSync(scratchPath, 'utf8'));
    const manualRejects = [
      { repo: 'huggingface/smolagents', pr_number: 3403, kind: 'defect', reason: 'SZZ false-positive intro commit (touched TransformersModel, not LiteLLMModel)' },
      { repo: 'huggingface/smolagents', pr_number: 3294, kind: 'defect', reason: 'intro commit only added copy_context(), did not introduce parallel_calls dict keying' },
      { repo: 'anthropics/claude-agent-sdk-python', pr_number: 1503, kind: 'defect', reason: 'SZZ false-positive intro commit (added list_subagents, not _find_project_dir fallback)' },
      { repo: 'langchain-ai/langchain', pr_number: 42519, kind: 'defect', reason: 'SZZ false-positive intro match on typing import line' },
      { repo: 'vercel/ai', pr_number: 26888, kind: 'defect', reason: 'v6 backport duplicate of selected vercel/ai#26886' },
      { repo: 'stanfordnlp/dspy', pr_number: 11262, kind: 'defect', reason: 'repo cap (max 3 defects per repo already reached by dspy #11285, #11190, #11265)' },
      { repo: 'openai/openai-agents-python', pr_number: 7027, kind: 'defect', reason: 'examples/ Twilio demo greeting text, not agent runtime contract' },
      { repo: 'openai/openai-agents-python', pr_number: 7032, kind: 'defect', reason: 'Hindi/Bengali punctuation regex in voice utils, not agent contract' },
      { repo: 'pydantic/pydantic-ai', pr_number: 20711, kind: 'defect', reason: 'CLI rich markup escaping, not core agent runtime contract' },
      { repo: 'langchain-ai/langgraph', pr_number: 10241, kind: 'defect', reason: 'CLI billing notice date text change, not runtime defect' },
      { repo: 'modelcontextprotocol/typescript-sdk', pr_number: 3209, kind: 'normal', reason: 'included docs/.vitepress/nav.ts' },
      { repo: 'langchain-ai/langchain', pr_number: 42578, kind: 'normal', reason: 'CI script (.github/scripts/), not agent runtime code' },
      { repo: 'vercel/ai', pr_number: 26873, kind: 'normal', reason: 'chore model-catalog config update, not runtime logic' },
      { repo: 'BerriAI/litellm', pr_number: 62108, kind: 'normal', reason: 'e2e CI test script, not runtime logic' },
      { repo: 'modelcontextprotocol/python-sdk', pr_number: 4163, kind: 'normal', reason: 'security fix (duplicate Host/Origin headers), excluded from normal PR pool' },
      { repo: 'modelcontextprotocol/python-sdk', pr_number: 4160, kind: 'normal', reason: 'bug fix (float overflow), excluded from normal PR pool' },
    ];
    const logged = new Set();
    for (const r of [...manualRejects, ...(raw.rejectedLog || [])]) {
      const k = `${r.repo}#${r.pr_number}`;
      if (selectedKeys.has(k) || logged.has(k)) continue;
      logged.add(k);
      manifestRows.push({
        id: `tb-rej-${String(logged.size).padStart(3, '0')}`,
        track: 'track_b',
        kind: r.kind || 'defect',
        status: 'rejected',
        repo: r.repo,
        pr_number: r.pr_number,
        pr_title: r.title || '',
        rejection_reason: r.reason,
      });
    }
  }

  fs.writeFileSync(TRACK_B_MANIFEST_PATH, manifestRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(TRACK_B_GOLD_PATH, goldRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const selDef = manifestRows.filter((r) => r.status === 'selected' && r.kind === 'defect');
  const selNorm = manifestRows.filter((r) => r.status === 'selected' && r.kind === 'normal');
  const rej = manifestRows.filter((r) => r.status === 'rejected');
  console.log(`\n=== Track B Dataset Built ===`);
  console.log(`- Selected Defects: ${selDef.length} (${new Set(selDef.map((r) => r.repo)).size} repos)`);
  console.log(`- Selected Normals: ${selNorm.length} (${new Set(selNorm.map((r) => r.repo)).size} repos)`);
  console.log(`- Logged Rejections: ${rej.length}`);
  console.log(`- Manifest: ${TRACK_B_MANIFEST_PATH}`);
  console.log(`- Gold: ${TRACK_B_GOLD_PATH}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
