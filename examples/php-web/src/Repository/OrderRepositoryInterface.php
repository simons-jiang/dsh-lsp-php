<?php

declare(strict_types=1);

namespace App\Repository;

use App\Domain\Order;

/**
 * 订单仓储契约。
 */
interface OrderRepositoryInterface
{
    public function find(string $number): ?Order;

    /**
     * @return Order[]
     */
    public function all(): array;

    public function save(Order $order): void;
}
