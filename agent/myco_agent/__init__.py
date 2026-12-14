import uuid

from .manifest import own_manifest

AGENT_VERSION = "0.1.0"
SESSION_ID = uuid.uuid4().hex
# #1354: the hash of the sources this process started from, read once at start.
AGENT_MANIFEST = own_manifest()
