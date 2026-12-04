"""Django adapter for the tideline sync protocol."""

# The wire protocol's version (docs/protocol.md, "Versions"): changes only when the wire format
# or a rule does, never with the package version. Matches PROTOCOL_VERSION in @tideline/protocol.
PROTOCOL_VERSION = 1
# The request header that carries it. Matches PROTOCOL_HEADER in @tideline/protocol.
PROTOCOL_HEADER = "tideline-protocol"
