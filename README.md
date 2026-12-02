# orca

## What it is

orca is an everything agent. You talk to an orchestrator that manages subagents for you. It shares context across your chats and makes plugins for the specific work you're doing.

## Why orca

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
Gemini handles text turns with its own tools and history. Open `/gemini` if Google asks you to verify your account.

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
