#!/bin/sh
# Starts the sweetpad CLI beside this file. Its build server gets the cache of sweetpad-bsp.js in front, which runs on
# the app's Bun. Without that one, as in a checkout, the build server runs alone. fetch-builtin-extensions puts this file
# in SweetPad's cli folder, and the link sweetpad-cli.js writes leads here.
self=$0
if [ -L "$self" ]; then
	self=$(/usr/bin/readlink "$self")
fi
here=$(cd "${self%/*}" && pwd)
bun=$here/../../../../bun
if [ "$1 $2" = 'bsp serve' ] && [ -x "$bun" ] && [ -f "$here/../out/sweetpad-bsp.js" ]; then
	# Bun reads bunfig.toml from the folder it starts in, and that one is the user's project.
	SWEETPAD_BSP_FOLDER=$PWD
	export SWEETPAD_BSP_FOLDER
	cd "$here" && exec "$bun" --no-env-file --smol "$here/../out/sweetpad-bsp.js" "$here/sweetpad" "$@"
fi
exec "$here/sweetpad" "$@"
