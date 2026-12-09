<?php

declare(strict_types=1);

namespace Acme\Money;

/**
 * 把「元」的字符串转成 Money。
 */
function money_from_yuan(string $yuan, string $currency = 'CNY'): Money
{
    return Money::of((int) round(((float) $yuan) * 100), $currency);
}

/**
 * 按比例折扣。
 */
function money_discount(Money $money, int $percentOff): Money
{
    return Money::of((int) round($money->cents() * (100 - $percentOff) / 100), $money->currency());
}
