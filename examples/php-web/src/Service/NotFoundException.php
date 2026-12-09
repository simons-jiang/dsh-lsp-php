<?php

declare(strict_types=1);

namespace App\Service;

use RuntimeException;

/**
 * 资源不存在。
 */
final class NotFoundException extends RuntimeException
{
}
