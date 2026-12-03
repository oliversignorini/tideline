<?php

namespace Tideline\Laravel;

use Exception;
use Illuminate\Http\JsonResponse;

/** A request that fails as a whole (docs/protocol.md, "Errors"). Laravel renders it. */
class ProtocolError extends Exception
{
    public function __construct(public readonly int $status, public readonly string $errorCode, string $message)
    {
        parent::__construct($message);
    }

    /** Not logged: a refused request is the protocol working, not an error. */
    public function report(): void {}

    public function render(): JsonResponse
    {
        return new JsonResponse(['error' => ['code' => $this->errorCode, 'message' => $this->getMessage()]], $this->status);
    }
}
