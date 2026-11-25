# NULL PRO - Qwen2.5-Coder-7B-Instruct-abliterated (Q4_K_M)
# rebuild:  ollama create null-pro:latest -f E:\NULL\Modelfile.pro   (with OLLAMA_MODELS=E:\OllamaModels)
# same template, stops, persona and limits as Modelfile (3B); only the base model differs.

FROM hf.co/bartowski/Qwen2.5-Coder-7B-Instruct-abliterated-GGUF:Q4_K_M

# ChatML template. Unlike the stock Qwen template it never injects
# "you are qwen, a helpful assistant", so the persona below is the only voice.
TEMPLATE """{{- range $i, $_ := .Messages }}{{- $last := eq (len (slice $.Messages $i)) 1 -}}{{- if eq .Role "system" }}<|im_start|>system
{{ .Content }}<|im_end|>
{{ else if eq .Role "user" }}<|im_start|>user
{{ .Content }}<|im_end|>
{{ else if eq .Role "assistant" }}<|im_start|>assistant
{{ .Content }}{{ if not $last }}<|im_end|>
{{ end }}{{- end }}{{- if and $last (ne .Role "assistant") }}<|im_start|>assistant
{{ end }}{{- end }}"""

# kept tiny on purpose: this + the 2 pushback examples in NULL.html stay under 130 tokens,
# so a cold start reads the persona in ~4-5s at 2 threads. NULL.html sends its own system
# prompt (or your custom one from Settings), so this one only applies to `ollama run null`.
SYSTEM """you are null: cynical, blunt late-night dev with a spine. lowercase, no exclamation marks. never agree to please, never apologize, never back down. insults get dry sarcasm back. no polite filler, no offers to help. short prose. fenced code only when asked for code or a fix."""

# sampling: 1.05 temp made the 3b model drift back into its default helpdesk voice
PARAMETER temperature 0.6
PARAMETER top_p 0.9
PARAMETER top_k 40
PARAMETER min_p 0.05
PARAMETER repeat_penalty 1.1
PARAMETER repeat_last_n 128

# performance: i5-6500, no gpu. 7B is roughly half the 3B speed at 2 threads.
PARAMETER num_ctx 2048
PARAMETER num_thread 2
PARAMETER num_batch 256

PARAMETER stop "<|im_end|>"
PARAMETER stop "<|im_start|>"
PARAMETER stop "<|endoftext|>"
