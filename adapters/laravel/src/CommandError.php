<?php

namespace Tideline\Laravel;

use Exception;

/**
 * Thrown by a host command to answer `rejected` (or `conflicted`) with the host's own
 * code (docs/protocol.md, "Push"). Its writes roll back.
 */
class CommandError extends Exception
{
    /** @param 'rejected'|'conflicted' $status */
    public function __construct(
        public readonly string $errorCode,
        string $message = '',
        public readonly string $status = 'rejected',
    ) {
        parent::__construct($message);
    }
}
