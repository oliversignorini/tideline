<?php

namespace App\Providers;

use App\Notes;
use Illuminate\Auth\GenericUser;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\ServiceProvider;
use Tideline\Laravel\Tideline;

/**
 * The demo's answers to the adapter's hooks. Users are bearer tokens: ann reads and writes a,
 * bob reads and writes b, cat only reads both (docs/protocol.md, "Conformance").
 */
class AppServiceProvider extends ServiceProvider
{
    private const READS = ['ann' => ['a'], 'bob' => ['b'], 'cat' => ['a', 'b']];

    private const WRITES = ['ann' => ['a'], 'bob' => ['b']];

    public function boot(): void
    {
        Auth::viaRequest('demo-token', function (Request $request) {
            $token = (string) $request->bearerToken();

            return isset(self::READS[$token]) ? new GenericUser(['id' => $token]) : null;
        });
        Gate::define('tideline.read', fn (GenericUser $user, string $scope) => in_array($scope, self::READS[$user->getAuthIdentifier()] ?? [], true));
        Gate::define('tideline.write', fn (GenericUser $user, string $scope) => in_array($scope, self::WRITES[$user->getAuthIdentifier()] ?? [], true));

        Tideline::rows('note', Notes::rows(...));
        Tideline::command('notes.create', Notes::create(...));
        Tideline::command('notes.rename', Notes::rename(...));
        Tideline::command('notes.delete', Notes::delete(...));
    }
}
