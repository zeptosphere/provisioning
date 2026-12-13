# provisioning

The mixer: scripted, idempotent provisioning and maintenance of entity spaces.

## What belongs here

The Mixer itself, its command-line interface, the script conventions (setup, reset, remove), and the library of
scripts that establish objects, classes, relationships and behaviour for the examples.

## What does not belong here

The examples' application code (see `library`), or the server the scripts talk to (see `morpheus`).

## State

Private, and empty apart from this note. No licence has been chosen; nothing here is published until that decision is recorded.

The mixer exists as a single file inside another tool — `zs1/tools/carbonator/mixer.js`, with `MIXER.md` beside it —
and has to be separated and given a command of its own before it can be released from here.

## Superseded, in part

The tool that was the Mixer now lives in [zeptosphere/proteus](https://github.com/zeptosphere/proteus) as
**Proteus**, version 1.0.0, and its scripts are `.proteus` files. The copy in `mixer/` here is the version it
replaced; it is kept for history and is not maintained.
