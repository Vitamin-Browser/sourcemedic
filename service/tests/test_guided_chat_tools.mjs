// Port of the non-Tinker cases of tests/test_guided_chat_tools.py. Chat with tools is served by the
// Tinker backend (cookbook renderer: openai_messages_to_cookbook, parse_chat_response, sample_chat),
// which stays in the Python service; skipped here: ConversionTests (3 of 4), ParseTests,
// SampleChatTests (3 of 4) and InklingRendererTests.
import assert from 'node:assert/strict';
import { modelContextWindow } from '../src/guided_schema.mjs';
import {
  BACKENDS, ContextWindowExceededError, OpenAICompatClient, PiClient, makeModelClient,
} from '../src/model_clients.mjs';

// ConversionTests.test_context_window_from_model_id
assert.equal(modelContextWindow('thinkingmachines/Inkling-2-Mini:peft:65536:free'), 65536);
assert.equal(modelContextWindow('gpt-4o'), null);

// SampleChatTests.test_an_openai_compatible_server_takes_chat_as_it_is: a server in front of one passes
// chat requests through; the client has no chat method to misuse.
const client = new OpenAICompatClient({ model: 'm', baseUrl: 'http://127.0.0.1:9' });
assert.equal(client.sampleChat, undefined);
assert.equal(client.guidedDecoding, true);
assert.equal(new PiClient({}).guidedDecoding, false);

// Tinker is the Python service's: a clear error rather than a missing client.
assert.deepEqual([...BACKENDS], ['openai_compat', 'pi']);
await assert.rejects(makeModelClient('tinker', {}), /needs the Python SourceMedic service/);
await assert.rejects(makeModelClient({ backend: 'vllm' }), /^Error: Unsupported backend 'vllm'/);

// The context-window error reads like OpenAI's, which agents detect.
const err = new ContextWindowExceededError(100, 64);
assert.equal(err.code, 'context_length_exceeded');
assert.match(err.message, /maximum context length is 64 tokens/);

console.log('guided chat tools (non-Tinker): ok');
