#!/bin/sh
# Installed for the duration of one commit. Old Git also needs the repository's original hook here.
set -eu
check_commit() {
    case "$1" in
        prepared|committed) ;;
        aborted) rm -f "$RSCODE_CHECK_DIR/pending"; return 0 ;;
        *) return 0 ;;
    esac
    while read -r old new ref; do
        case "$ref" in
            HEAD|refs/heads/*) ;;
            *) continue ;;
        esac
        if test "$1" = committed; then
            if test -f "$RSCODE_CHECK_DIR/pending" && test "$(cat "$RSCODE_CHECK_DIR/pending")" = "$new"; then
                mv "$RSCODE_CHECK_DIR/pending" "$RSCODE_CHECK_DIR/accepted"
            fi
            continue
        fi
        test ! -f "$RSCODE_CHECK_DIR/accepted" || continue
        current=$(git symbolic-ref -q HEAD || printf HEAD)
        if test "$ref" != HEAD && test "$ref" != "$current"; then
            continue
        fi
        if test "$current" != "$RSCODE_CHECK_REF" || test "$old" != "$RSCODE_CHECK_HEAD"; then
            echo "HEAD changed during the commit." >&2
            exit 1
        fi
        if test -f "$RSCODE_CHECK_DIR/pending" && test "$(cat "$RSCODE_CHECK_DIR/pending")" = "$new"; then
            continue
        fi
        tree=$(git rev-parse --verify "$new^{tree}")
        if test "$tree" != "$RSCODE_CHECK_TREE"; then
            if test "$RSCODE_EXACT_INDEX" = 1; then
                echo "A Git hook changed the staged selection. Review the staged files and try again." >&2
                exit 1
            fi
            git diff-tree -r -z --raw --no-renames --no-abbrev --no-commit-id --ignore-submodules=none "$RSCODE_CHECK_BASE" "$tree" > "$RSCODE_CHECK_DIR/proposed"
            if test "$RSCODE_CHECK_TEST" = 1; then
                cat "$RSCODE_CHECK_DIR/selection" "$RSCODE_CHECK_DIR/proposed" | "$RSCODE_CHECK_EDITOR" --exact git_commit::selection::verify_proposed_commit --nocapture
            else
                cat "$RSCODE_CHECK_DIR/selection" "$RSCODE_CHECK_DIR/proposed" | "$RSCODE_CHECK_EDITOR" --verify-git-commit-selection
            fi
        fi
        printf '%s\n' "$new" > "$RSCODE_CHECK_DIR/pending"
    done
}

if test -n "$RSCODE_FORWARD_HOOKS" && test -x "$RSCODE_FORWARD_HOOKS/reference-transaction"; then
    updates=$(cat)
    printf '%s\n' "$updates" | "$RSCODE_FORWARD_HOOKS/reference-transaction" "$@" || {
        # Only a prepared transaction can be vetoed. Once committed, the index must still follow it.
        test "$1" != prepared || exit 1
    }
    printf '%s\n' "$updates" | check_commit "$@"
else
    check_commit "$@"
fi
