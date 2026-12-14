# pi-provider-instructions

A pi extension that adds instructions for one provider's models and nothing for any other.

The package holds one markdown file per provider, named after it (`openai-codex.md`). Before each run, a `before_agent_start` handler reads the file named after the active model's provider (`ctx.model.provider`) and adds it as the `<provider-instructions>` prompt section. Under a provider with no file it changes nothing, so that provider's prompt is exactly as it was without the extension.

Not published yet: it is measured with diazo's replay first.
