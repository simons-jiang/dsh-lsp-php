<?php

declare(strict_types=1);

namespace App\Domain;

use RuntimeException;

/**
 * 非法的订单状态流转。
 */
final class OrderTransitionException extends RuntimeException
{
}
