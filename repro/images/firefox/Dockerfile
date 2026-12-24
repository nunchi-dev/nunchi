# Pinned Firefox for repro/envs/firefox-linux-llvmpipe.yaml (golden fixtures). Everything that
# changes raw values is fixed here, as in ../chromium/Dockerfile:
#
# - No "# syntax" directive: BuildKit parses this file with its built-in frontend instead of
#   pulling a floating frontend image that the content tag does not cover.
# - Base: Microsoft's Playwright image for Python 1.65.3 on Ubuntu 24.04, pinned by digest (the
#   same image as ../chromium). The Playwright release pins the Firefox build (Playwright's
#   patched Firefox 159.0) and installs it with its system dependencies, Xvfb and Mesa.
# - Headless Firefox creates no GL context, so WebGL would be missing. The driver runs Firefox
#   headed on an Xvfb display with the env spec's screen, where Mesa's llvmpipe renders WebGL;
#   the env spec's gpuBackend llvmpipe asks for this. Mesa and Xvfb are pinned by the base image.
# - Extra packages come from the Ubuntu archive snapshot taken at SNAPSHOT, so a rebuild installs
#   identical versions: the Noto core fonts (fontsProfile linux-base-noto), the en_US locale and
#   iproute2 (tc/netem and the loopback MTU, for the network scenarios an env spec may declare).
# - The Playwright Python package comes from PyPI with pinned hashes.
# - fontconfig renders with grayscale antialiasing and no hinting or subpixel positioning, which
#   Firefox follows on Linux.
#
# The image holds no Nunchi code: the runner mounts the driver, the harness page and the SDK build
# under test at run time and starts the container without network access.
FROM mcr.microsoft.com/playwright/python:v1.65.3-noble@sha256:480ed4660a817474a498c4d4f8cd58871a6d4354e57aa048d8ed53c3f2cc17f6

ARG SNAPSHOT=20261201T000000Z
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get -o Acquire::Retries=5 update --snapshot "${SNAPSHOT}" \
    && apt-get -o Acquire::Retries=5 install --snapshot "${SNAPSHOT}" -y --no-install-recommends \
        fonts-noto-core iproute2 locales \
    && sed -i 's/^# *\(en_US.UTF-8 UTF-8\)/\1/' /etc/locale.gen \
    && locale-gen \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /opt/nunchi/requirements.txt
RUN python3 -m pip install --break-system-packages --no-cache-dir --no-deps --require-hashes \
        --only-binary=:all: -r /opt/nunchi/requirements.txt

COPY fontconfig/local.conf /etc/fonts/local.conf
COPY image_info.py /opt/nunchi/image_info.py
RUN fc-cache -f \
    && python3 /opt/nunchi/image_info.py "${SNAPSHOT}" > /opt/nunchi/image.json

ENV TZ=UTC \
    LANG=en_US.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1

LABEL org.opencontainers.image.title="nunchi-repro-firefox" \
      org.opencontainers.image.description="Pinned Firefox for Nunchi golden fixtures" \
      org.opencontainers.image.source="https://github.com/nunchi-dev/nunchi" \
      org.opencontainers.image.licenses="Apache-2.0" \
      dev.nunchi.env="firefox-linux-llvmpipe" \
      dev.nunchi.playwright="1.65.3"
