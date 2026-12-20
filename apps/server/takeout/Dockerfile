# The Google Photos import worker (Takeout). Built at install time as local/neo-takeout:<IMAGE_TAG>; base and dependencies are pinned.
# It reads untrusted archives, so it is not the iCloud worker's image: that one holds the Apple password.
# After any change in this folder: update IMAGE_TAG (apps/server/src/backups/takeout/image.test.ts says to what).
FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HOME=/tmp
COPY requirements.txt /opt/neo_takeout/
RUN pip install --no-cache-dir --disable-pip-version-check --require-hashes -r /opt/neo_takeout/requirements.txt
COPY *.py schema.json /opt/neo_takeout/
ENTRYPOINT ["python", "-u", "-I", "/opt/neo_takeout/worker.py"]
