# Orca

## What it is

Orca is a multi-agent harness focused on managing scope. You talk to an orchestrator that manages subagents for you. It shares context across your chats and makes plugins for the specific work you're doing.

## Ideas

- **Shared memory (bubbles):** chats share a memory tree of decisions, how things work and open questions, plus a notebook and your saved preferences, so a new chat already knows your project and how you like to work.
- **A light orchestrator:** it delegates the real work and compacts its own history in the background, keeping tasks and preferences intact, so long sessions don't run out of room.
- **Isolated workers:** each worker runs on its own git branch and worktree and opens a PR; nothing merges on its own.
- **Plugins on the spot:** orca writes plugins for what you're doing — tools, tabs, background watchers, runners.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/wabarurse/orca/main/install.sh | sh
```

## Connect a model

Orca uses the OpenAI-compatible Chat Completions API by default. Set `OPENAI_API_KEY` in your environment and run `orca` to use OpenAI with the default model, `gpt-4.1`.

For another deployment, edit `~/.orca/config.toml` (or `$ORCA_HOME/config.toml`). Set `apiBaseUrl` and `model` to the base URL and model ID your deployment provides.

| Deployment | `apiBaseUrl` | Key environment variable |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| Anthropic's compatibility API | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` |
| Local server, for example Ollama | `http://localhost:11434/v1` | Optional |

```toml
apiBaseUrl = "http://localhost:11434/v1"
model = "your-local-model-id"
modelContextTokens = 32768
```

Use a model and server that support streaming Chat Completions and function calling for agent tools. Set `modelContextTokens` to the context size configured on your server. The API route caps each response at 8,192 tokens by default. Set `modelOutputTokens` to adjust that cap to your deployment. Use `/model <id>` to change a conversation's model or `/model` to browse models when the server exposes a model list.

The hosted URLs above select their corresponding environment variable automatically. Set `apiKeyEnv` to the **name** of a different environment variable for custom authenticated endpoints. For shell-based configuration, `OPENAI_BASE_URL` is used when `apiBaseUrl` is empty and can be paired with `OPENAI_API_KEY`. Put the key value in your shell environment and keep only the variable name in `config.toml`. Start a fresh Orca process and conversation daemon after changing environment variables.

Set `workerModel` to give worker agents a separate model on the same endpoint. Set `workerContextTokens` for its context window. Without a worker model, workers inherit the conversation model.

### Subscription accounts

Set `modelTransport = "subscription"` in the same file and choose a model available to your subscription. Claude model IDs use the Claude Code subscription path. OpenAI model IDs use the Codex subscription path. Sign in with `orca login anthropic` or `orca login openai`. Subscription-native effort, fast mode, and web search are available through these paths.

## Then

Run `orca` in a project folder and ask it anything, including how to use orca itself. It has a skill with every orca command, so it can help you from there.

```
                                       #,
                                       ###
                                       ####
                                       #####
                                       ######
                                      ########,
                                ,,################,,,,,
                          ,,#################################,,
                     ,,##########################################,,
                  ,#########################################, ''#####,
               ,#############################################,,   '####,
             ,##################################################,,,,####,
           ,###########''''           ''''###############################
         ,#####''   ,,,,##########,,,,          '''####'''          '####
       ,##' ,,,,###########################,,,                        '##
      ' ,,###''''                  '''############,,,
    ,,##''                                '''############,,,,        ,,,,,,###''
 ,#''                                            '''#######################'''
'                                                          ''''####''''
```
