# The iCloud archive worker. Built at install time as local/neo-icloud:<IMAGE_TAG>; base and dependencies are pinned.
# After any change in this folder: update IMAGE_TAG (apps/server/src/backups/icloud/image.test.ts says to what).
FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HOME=/tmp
COPY requirements.txt /opt/neo_icloud/
RUN pip install --no-cache-dir --disable-pip-version-check --require-hashes -r /opt/neo_icloud/requirements.txt
COPY *.py /opt/neo_icloud/
ENTRYPOINT ["python", "-u", "/opt/neo_icloud/worker.py"]
