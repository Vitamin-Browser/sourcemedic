"""OpenAI chat with tools on the Tinker backend: message conversion, reply parsing and `sample_chat`.

Offline. The real Inkling `tml_v0` renderer and tokenizer are used when tinker_cookbook is installed
(they load without the network); the rest runs anywhere with stand-ins.
"""

import json
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import guided_inference as gi  # noqa: E402
from guided_inference import OpenAICompatClient, TinkerClient  # noqa: E402

INKLING = "thinkingmachines/Inkling-2-Mini"
TOOLS = [{"type": "function", "function": {
    "name": "write_file", "description": "Write a file",
    "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                   "required": ["path", "content"]}}}]
HISTORY = [
    {"role": "system", "content": "You are Pi."},
    {"role": "developer", "content": "Be brief."},
    {"role": "user", "content": [{"type": "text", "text": "Write hi to a.txt"}]},
    {"role": "assistant", "content": None, "tool_calls": [
        {"id": "call_abc", "type": "function", "function": {"name": "write_file", "arguments": '{"path":"a.txt","content":"hi"}'}}]},
    {"role": "tool", "tool_call_id": "call_abc", "content": "ok"},
]


class StandInRenderer:
    """Declares tools the way the tml adapter does; parse_response returns what the test queues."""

    def __init__(self, replies=None):
        self.replies = list(replies or [])
        self.parsed_inputs = []

    def create_conversation_prefix_with_tools(self, tools, system_prompt=""):
        prefix = [{"role": "system", "content": system_prompt}] if system_prompt else []
        return prefix + [{"role": "tool_declare", "content": json.dumps(tools)}]

    def get_stop_sequences(self):
        return [99]

    def parse_response(self, tokens):
        self.parsed_inputs.append(list(tokens))
        return self.replies.pop(0)

    def build_generation_prompt(self, messages, effort=0.0):
        self.prompt = messages
        return SimpleNamespace(length=lambda: 100)


def _call_fields(call):
    fn = getattr(call, "function", None)
    if fn is not None:
        return call.id, fn.name, fn.arguments
    return call["id"], call["function"]["name"], call["function"]["arguments"]


class ConversionTests(unittest.TestCase):
    def test_tools_and_tool_traffic_convert_to_cookbook_messages(self):
        conv = gi.openai_messages_to_cookbook(HISTORY, TOOLS, renderer=StandInRenderer())
        self.assertEqual([m["role"] for m in conv], ["system", "tool_declare", "user", "assistant", "tool"])
        self.assertEqual(conv[0]["content"], "You are Pi.\n\nBe brief.")
        self.assertEqual(json.loads(conv[1]["content"])[0]["name"], "write_file")
        self.assertEqual(conv[2]["content"], "Write hi to a.txt")
        self.assertEqual(conv[3]["content"], "")
        self.assertEqual(_call_fields(conv[3]["tool_calls"][0]), ("call_abc", "write_file", '{"path":"a.txt","content":"hi"}'))
        # The tool result gets its tool's name from the call it answers.
        self.assertEqual(conv[4], {"role": "tool", "content": "ok", "tool_call_id": "call_abc", "name": "write_file"})

    def test_no_tools_no_declaration_and_bad_arguments_survive(self):
        msgs = [{"role": "user", "content": "x"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c", "function": {"name": "f", "arguments": "not json"}}]},
                {"role": "function", "name": "f", "content": "r"}]
        conv = gi.openai_messages_to_cookbook(msgs, None, renderer=StandInRenderer())
        self.assertEqual([m["role"] for m in conv], ["user", "assistant", "tool"])
        self.assertEqual(json.loads(_call_fields(conv[1]["tool_calls"][0])[2]), {"_raw_arguments": "not json"})
        with self.assertRaisesRegex(ValueError, "unsupported chat message role"):
            gi.openai_messages_to_cookbook([{"role": "robot", "content": "x"}], None, renderer=StandInRenderer())

    def test_tool_specs_skip_what_is_not_a_function(self):
        specs = gi.openai_tools_to_tool_specs([{"type": "web_search"}, {"type": "function", "function": {"name": "a"}}, "x"])
        self.assertEqual(specs, [{"name": "a", "description": "", "parameters": {"type": "object", "properties": {}}}])

    def test_context_window_from_model_id(self):
        self.assertEqual(gi.model_context_window("thinkingmachines/Inkling-2-Mini:peft:65536:free"), 65536)
        self.assertIsNone(gi.model_context_window("gpt-4o"))


class ParseTests(unittest.TestCase):
    def test_parsed_tool_calls_get_unique_ids_and_finish_reason(self):
        call = {"id": "functions.write_file:0", "function": {"name": "write_file", "arguments": '{"path": "b"}'}}
        renderer = StandInRenderer([({"role": "assistant", "content": [{"type": "thinking", "thinking": "hmm"}, {"type": "text", "text": "Ok."}],
                                      "tool_calls": [call, dict(call)]}, "stop_sequence")])
        out = gi.parse_chat_response(renderer, [1, 2, 99], stop_reason="stop")
        msg = out["message"]
        self.assertEqual((msg["content"], msg["reasoning_content"], out["finish_reason"]), ("Ok.", "hmm", "tool_calls"))
        ids = [c["id"] for c in msg["tool_calls"]]
        self.assertTrue(all(re.fullmatch(r"call_[0-9a-f]{24}", i) for i in ids) and len(set(ids)) == 2)
        self.assertEqual(msg["tool_calls"][0]["function"], {"name": "write_file", "arguments": '{"path": "b"}'})

    def test_truncated_reply_is_closed_and_reparsed(self):
        renderer = StandInRenderer([({"role": "assistant", "content": "<|message_model|><|content_text|>Hi"}, "malformed"),
                                    ({"role": "assistant", "content": "Hi"}, "stop_sequence")])
        out = gi.parse_chat_response(renderer, [1, 2], stop_reason="length")
        self.assertEqual(renderer.parsed_inputs[1], [1, 2, 99])
        self.assertEqual((out["message"]["content"], out["finish_reason"]), ("Hi", "length"))

    def test_salvage_keeps_whole_calls_and_marks_broken_ones(self):
        raw = ('<|message_model|><|content_text|>Trying.<|end_message|>'
               '<|message_model|>foo<|content_invoke_tool_json|>{"name":"write_file","args":{"path":"x"}}<|end_message|>'
               '<|message_model|>write_file<|content_invoke_tool_json|>{"name":"write_file","args":{"path":<|end_message|>'
               '<|content_model_end_sampling|>')
        renderer = StandInRenderer([({"role": "assistant", "content": raw}, "malformed")])
        out = gi.parse_chat_response(renderer, [1, 99], stop_reason="stop")
        msg = out["message"]
        self.assertEqual(out["finish_reason"], "tool_calls")
        self.assertEqual([c["function"]["name"] for c in msg["tool_calls"]], ["write_file"])
        self.assertTrue(msg["content"].startswith("Trying.\n\n[The model wrote a tool call that could not be parsed"))
        self.assertNotIn("<|", msg["content"])
        self.assertEqual(len(out["unparsed_tool_calls"]), 1)

    def test_tool_calls_written_as_text_json_are_read_as_calls(self):
        # Smeagol (fine-tuned to answer in JSON) writes the native payload as plain text.
        def parse(text, names=frozenset({"change_page", "read_page"}), stop="stop"):
            renderer = StandInRenderer([({"role": "assistant", "content": text}, "stop_sequence")])
            return gi.parse_chat_response(renderer, [1, 99], stop_reason=stop, tool_names=set(names))
        out = parse('{"name":"change_page","args":{"instruction":"Hide the cookie banner."}}')
        self.assertEqual(out["finish_reason"], "tool_calls")
        self.assertIsNone(out["message"]["content"])
        self.assertEqual(out["message"]["tool_calls"][0]["function"],
                         {"name": "change_page", "arguments": '{"instruction": "Hide the cookie banner."}'})
        two = parse('```json\n[{"name":"read_page","arguments":"{}"},{"name":"change_page","args":{"instruction":"x"}}]\n```')
        self.assertEqual([c["function"]["name"] for c in two["message"]["tool_calls"]], ["read_page", "change_page"])
        # Anything else stays text: prose around it, an unoffered tool, extra keys, a cut-off reply.
        for text, stop in (('Sure: {"name":"change_page","args":{}}', "stop"), ('{"name":"rm_rf","args":{}}', "stop"),
                           ('{"name":"change_page","args":{},"why":"x"}', "stop"),
                           ('{"name":"change_page","args":{"instruction":"x"}}', "length")):
            out = parse(text, stop=stop)
            self.assertNotIn("tool_calls", out["message"])
            self.assertEqual(out["message"]["content"], text)


class FakeSampler:
    def __init__(self, tokens, stop_reason="stop"):
        self.tokens, self.stop_reason, self.calls = tokens, stop_reason, []

    def sample(self, prompt, num_samples, sampling_params):
        self.calls.append(sampling_params)
        seq = SimpleNamespace(tokens=self.tokens, stop_reason=self.stop_reason, logprobs=None)
        return SimpleNamespace(result=lambda timeout: SimpleNamespace(sequences=[seq]))


def _tinker_client(renderer, sampler, context_window=65536):
    cli = object.__new__(TinkerClient)
    cli.effort, cli.tinker_timeout_s, cli.context_window = 0.0, 90.0, context_window
    cli._renderer, cli._sampler, cli._tokenizer, cli._stop_seqs = renderer, sampler, None, [99]
    cli._types = SimpleNamespace(SamplingParams=lambda **kw: kw)
    return cli


class SampleChatTests(unittest.TestCase):
    def test_sample_chat_budget_and_result(self):
        renderer = StandInRenderer([({"role": "assistant", "content": "", "tool_calls": [
            {"id": None, "function": {"name": "write_file", "arguments": "{}"}}]}, "stop_sequence")])
        sampler = FakeSampler([5, 6, 99])
        out = _tinker_client(renderer, sampler).sample_chat(messages=HISTORY, tools=TOOLS, max_tokens=100000)
        self.assertEqual(sampler.calls[0]["max_tokens"], 65536 - 100)  # the caller's ask, up to what the window leaves
        self.assertEqual(sampler.calls[0]["stop"], [99])
        self.assertEqual(renderer.prompt[1]["role"], "tool_declare")
        self.assertEqual((out["finish_reason"], out["prompt_tokens"], out["completion_tokens"]), ("tool_calls", 100, 3))
        self.assertIsNone(out["message"]["content"])

        renderer = StandInRenderer([({"role": "assistant", "content": "hi"}, "stop_sequence")])
        sampler = FakeSampler([5, 99])
        out = _tinker_client(renderer, sampler).sample_chat(messages=HISTORY, tools=TOOLS, tool_choice="none")
        self.assertEqual(sampler.calls[0]["max_tokens"], gi.DEFAULT_CHAT_MAX_TOKENS)
        self.assertNotIn("tool_declare", [m["role"] for m in renderer.prompt])
        self.assertEqual(out["message"], {"role": "assistant", "content": "hi"})

    def test_a_prompt_that_fills_the_window_is_refused(self):
        with self.assertRaises(gi.ContextWindowExceededError) as ctx:
            _tinker_client(StandInRenderer(), FakeSampler([]), context_window=64).sample_chat(messages=HISTORY)
        self.assertEqual(ctx.exception.code, "context_length_exceeded")
        self.assertRegex(str(ctx.exception), r"maximum context length is 64 tokens")

    def test_a_forced_tool_choice_is_refused_not_ignored(self):
        for choice in ("required", {"type": "function", "function": {"name": "write_file"}}):
            with self.assertRaises(ValueError) as ctx:
                _tinker_client(StandInRenderer(), FakeSampler([])).sample_chat(messages=HISTORY, tools=TOOLS, tool_choice=choice)
            self.assertEqual(ctx.exception.code, "tool_choice_unsupported")

    def test_an_openai_compatible_server_takes_chat_as_it_is(self):
        # A server in front of one passes chat requests through; the client has no chat method to misuse.
        self.assertFalse(hasattr(OpenAICompatClient, "sample_chat"))
        self.assertTrue(OpenAICompatClient.guided_decoding)
        self.assertFalse(TinkerClient.guided_decoding)


def _inkling():
    try:
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer
        tok = get_tokenizer(INKLING)
        return tok, get_renderer("tml_v0", tok)
    except Exception:
        return None


INKLING_RENDERER = _inkling()


@unittest.skipUnless(INKLING_RENDERER, "tinker_cookbook with the Inkling tokenizer is not installed")
class InklingRendererTests(unittest.TestCase):
    def setUp(self):
        self.tok, self.renderer = INKLING_RENDERER

    def _reply_tokens(self, conversation, reply):
        from tinker_cookbook.renderers.base import TrainOnWhat
        model_input, weights = self.renderer.build_supervised_example(
            conversation + [reply], train_on_what=TrainOnWhat.LAST_ASSISTANT_MESSAGE)
        toks, w = model_input.to_ints(), weights.tolist()
        return [t for t, x in zip(toks, w) if x > 0]

    def test_prompt_declares_tools_and_renders_tool_traffic(self):
        conv = gi.openai_messages_to_cookbook(HISTORY, TOOLS, renderer=self.renderer)
        text = self.tok.decode(self.renderer.build_generation_prompt(conv, effort=0.0).to_ints())
        self.assertIn('<|message_system|>tool_declare<|content_xml|>[{"description":"Write a file","name":"write_file"', text)
        self.assertIn('<|message_model|>write_file<|content_invoke_tool_json|>{"name":"write_file","args":{"content":"hi","path":"a.txt"}}'
                      '<|end_message|><|content_model_end_sampling|><|message_tool|>write_file<|content_text|>ok<|end_message|>', text)

    def test_reply_tool_calls_parse_to_openai(self):
        conv = gi.openai_messages_to_cookbook(HISTORY, TOOLS, renderer=self.renderer)
        reply = {"role": "assistant", "content": "Writing b.", "tool_calls": [
            gi._cookbook_tool_call("x", "write_file", '{"path": "b.txt", "content": "yo"}')]}
        toks = self._reply_tokens(conv, reply)
        out = gi.parse_chat_response(self.renderer, toks, stop_reason="stop", tokenizer=self.tok)
        msg = out["message"]
        self.assertEqual((msg["content"], out["finish_reason"]), ("Writing b.", "tool_calls"))
        self.assertEqual(json.loads(msg["tool_calls"][0]["function"]["arguments"]), {"path": "b.txt", "content": "yo"})
        self.assertEqual(msg["tool_calls"][0]["function"]["name"], "write_file")

        # Sampling without the stop token in the reply, or cut off mid-text, still parses the text.
        text_toks = self._reply_tokens(conv, {"role": "assistant", "content": "All done, the file is written."})
        self.assertEqual(gi.parse_chat_response(self.renderer, text_toks[:-1], stop_reason="stop", tokenizer=self.tok)["message"]["content"],
                         "All done, the file is written.")
        cut = gi.parse_chat_response(self.renderer, text_toks[:5], stop_reason="length", tokenizer=self.tok)
        self.assertEqual(cut["finish_reason"], "length")
        self.assertNotIn("<|", cut["message"]["content"])

        # A call cut off by max_tokens is not run; the text says so.
        cut = gi.parse_chat_response(self.renderer, toks[:-8], stop_reason="length", tokenizer=self.tok)
        self.assertEqual(cut["finish_reason"], "length")
        self.assertNotIn("tool_calls", cut["message"])
        self.assertIn("reached its token limit inside a tool call", cut["message"]["content"])


if __name__ == "__main__":
    unittest.main()
