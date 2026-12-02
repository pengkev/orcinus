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
orca login anthropic
orca login openai
```

**Gemini with a Google subscription.** Install Google’s Antigravity CLI (`agy`), then run `/login gemini personal`
inside an Orca chat. Choose your Google account in the browser. Once Google confirms sign-in, the chat header shows
`gemini:personal`. Run `/model` to see the models Google offers for that sign-in. Over SSH, follow the sign-in
instructions in the terminal. [Install Antigravity](https://antigravity.google/docs/install/)

Orca saves names like `personal` and `work` as local labels. Antigravity keeps one Google account signed in per OS
user. Use `/accounts gemini:work` to switch to a saved label and choose its Google account when prompted.
`/logout gemini personal` forgets that label and signs it out if active. Your Orca chat transcript is preserved.

Gemini handles text turns in the project folder using Antigravity’s own tools and conversation history. If Google
requests account verification, open `/antigravity`, follow Google’s verification link, then resend your message.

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
