<?php

namespace Tideline\Laravel\Http;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Tideline\Laravel\Tideline;

/**
 * `426 protocol_mismatch` for a request in another protocol version (docs/protocol.md,
 * "Versions"). The service provider puts it ahead of the host's auth middleware. A request
 * without the header is read as version 1.
 */
final class ProtocolVersion
{
    public function handle(Request $request, Closure $next): Response
    {
        if ($request->header('tideline-protocol', '1') === (string) Tideline::PROTOCOL_VERSION) {
            return $next($request);
        }

        return new JsonResponse(['error' => [
            'code' => 'protocol_mismatch',
            'message' => 'This server speaks tideline protocol '.Tideline::PROTOCOL_VERSION.': update the app.',
            'supported' => [Tideline::PROTOCOL_VERSION],
        ]], 426);
    }
}
