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

## Log in

```sh
orca login gemini personal
orca login openai personal
orca login anthropic personal
```

For Google subscriptions, install [Google’s Antigravity CLI](https://antigravity.google/docs/install/) (`agy`).
In an Orca chat, run `/login gemini personal` and choose your Google account. The header then shows
`gemini:personal`. Use `/model` to choose a Gemini model.

Names like `personal` and `work` are local labels. Google’s CLI keeps one account signed in per OS user.
Use `/accounts gemini:work` to switch labels or `/logout gemini work` to forget one.
Gemini handles text turns and keeps its own conversation history. In chats with plugins, Gemini calls the
orchestrator’s Orca tools, so shell commands go through the same checks and environment setup as other
providers. Plugins that need to change the model request itself still require an Orca-managed provider.
Open `/gemini` if Google asks you to verify your account.

### OpenRouter and API keys

```sh
orca login openrouter work         # sign in to OpenRouter in the browser
orca login openrouter work --key   # or paste an OpenRouter API key
orca login openai work --key
orca login anthropic work --key
```

`orca login openrouter <name>` opens OpenRouter in the browser and saves the key it issues (labelled
`orca (<name>)` in your OpenRouter keys). With `--key`, Orca asks for the key without showing it and checks it
once with the provider. Keys are saved under `~/.orca` (only your user can read them). In the TUI, `/login` lists
these choices next to the subscription sign-ins. Signing in or picking the account with `/accounts openrouter:work`
switches the chat to that account and one of its models; `/model <id>` picks another (OpenRouter models look like
`anthropic/claude-sonnet-4.5`). `/logout openrouter work` removes a saved key. OpenRouter accounts have no reasoning effort, fast mode or
web search; an OpenAI key has no web search.

Set `workerModel` in `~/.orca/config.toml` to give worker agents their own model (for example `workerModel = "anthropic/claude-sonnet-4.5"`); without it, workers use the chat's model.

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
