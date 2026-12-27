#!/bin/sh
# Debian packages of a plugin's window, run by its Dockerfile: X server with VNC, window manager, file dialogs, software
# Vulkan and sound.
set -eux
apt-get update
apt-get install -y --no-install-recommends \
  tigervnc-standalone-server openbox zenity fonts-dejavu-core \
  mesa-vulkan-drivers libvulkan1 libegl1 \
  libx11-6 libx11-xcb1 libxcursor1 libxi6 libxrandr2 libxkbcommon0 libxkbcommon-x11-0 \
  pulseaudio pulseaudio-utils libasound2 libasound2-plugins
rm -rf /var/lib/apt/lists/*
# Xvnc runs as the plugin's user and cannot create the socket folder with the right owner itself.
install -d -m 1777 /tmp/.X11-unix
