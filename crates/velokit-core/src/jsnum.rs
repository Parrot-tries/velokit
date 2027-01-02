//! ECMAScript-compatible number formatting and rounding.
//!
//! VeloKit's canonical chart export and its validation messages are produced by JavaScript,
//! so byte-for-byte parity needs JavaScript's `Number#toString`, `Math.round` and a
//! `toFixed`-compatible formatter instead of Rust's defaults.

/// Formats an `f64` exactly like `JSON.stringify(number)` / `Number.prototype.toString()`.
///
/// Non-finite values become `null`, matching `JSON.stringify`. Negative zero becomes `0`.
pub fn js_number_to_string(value: f64) -> String {
    if !value.is_finite() {
        return "null".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let negative = value < 0.0;
    let magnitude = value.abs();
    // Rust's `{:e}` emits the shortest round-trip digit string, same as ECMAScript's
    // Number::toString, in the form `d[.ddd]e[-]exp`.
    let scientific = format!("{magnitude:e}");
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|ch| *ch != '.').collect();
    let k = digits.len() as i32;
    let n = exponent + 1;

    let mut out = String::new();
    if negative {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        if n > 1 {
            out.push('+');
        }
        out.push_str(&(n - 1).to_string());
    }
    out
}

/// JavaScript `Math.round`: halves round toward positive infinity (and `-0` stays negative).
pub fn js_round(value: f64) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let floor = value.floor();
    // `value - floor` is exact for values in the range where rounding matters.
    let diff = value - floor;
    let rounded = if diff < 0.5 { floor } else { floor + 1.0 };
    if rounded == 0.0 && value < 0.0 {
        -0.0
    } else {
        rounded
    }
}

/// Unsigned little-endian base-2^32 integer, just enough for exact `toFixed` rounding.
#[derive(Debug, Clone, PartialEq, Eq)]
struct BigUint {
    limbs: Vec<u32>,
}

impl BigUint {
    fn from_u64(mut value: u64) -> Self {
        let mut limbs = Vec::new();
        while value > 0 {
            limbs.push((value & 0xffff_ffff) as u32);
            value >>= 32;
        }
        Self { limbs }
    }

    fn normalize(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
    }

    fn is_zero(&self) -> bool {
        self.limbs.is_empty()
    }

    fn mul_small(&mut self, factor: u32) {
        if self.is_zero() || factor == 1 {
            return;
        }
        let mut carry: u64 = 0;
        for limb in &mut self.limbs {
            let product = (*limb as u64) * (factor as u64) + carry;
            *limb = (product & 0xffff_ffff) as u32;
            carry = product >> 32;
        }
        if carry > 0 {
            self.limbs.push(carry as u32);
        }
    }

    fn add_one(&mut self) {
        let mut carry = 1u64;
        for limb in &mut self.limbs {
            let sum = *limb as u64 + carry;
            *limb = (sum & 0xffff_ffff) as u32;
            carry = sum >> 32;
            if carry == 0 {
                return;
            }
        }
        if carry > 0 {
            self.limbs.push(carry as u32);
        }
    }

    fn shl_bits(&mut self, shift: usize) {
        if self.is_zero() || shift == 0 {
            return;
        }
        let word_shift = shift / 32;
        let bit_shift = shift % 32;
        let mut result = vec![0u32; word_shift];
        if bit_shift == 0 {
            result.extend_from_slice(&self.limbs);
        } else {
            let mut carry: u32 = 0;
            for limb in &self.limbs {
                let next = (*limb << bit_shift) | carry;
                result.push(next);
                carry = *limb >> (32 - bit_shift);
            }
            if carry != 0 {
                result.push(carry);
            }
        }
        self.limbs = result;
        self.normalize();
    }

    fn shr_bits(&self, shift: usize) -> BigUint {
        let word_shift = shift / 32;
        if word_shift >= self.limbs.len() {
            return BigUint { limbs: Vec::new() };
        }
        let bit_shift = shift % 32;
        let mut limbs = Vec::with_capacity(self.limbs.len() - word_shift);
        if bit_shift == 0 {
            limbs.extend_from_slice(&self.limbs[word_shift..]);
        } else {
            let source = &self.limbs[word_shift..];
            for index in 0..source.len() {
                let low = source[index] >> bit_shift;
                let high = source
                    .get(index + 1)
                    .map(|next| next << (32 - bit_shift))
                    .unwrap_or(0);
                limbs.push(low | high);
            }
        }
        let mut out = BigUint { limbs };
        out.normalize();
        out
    }

    fn bit(&self, position: usize) -> bool {
        let word = position / 32;
        let bit = position % 32;
        self.limbs
            .get(word)
            .map(|limb| (limb >> bit) & 1 == 1)
            .unwrap_or(false)
    }

    fn div_rem_small(&mut self, divisor: u32) -> u32 {
        let mut remainder: u64 = 0;
        for limb in self.limbs.iter_mut().rev() {
            let current = (remainder << 32) | (*limb as u64);
            *limb = (current / divisor as u64) as u32;
            remainder = current % divisor as u64;
        }
        self.normalize();
        remainder as u32
    }

    fn to_decimal(&self) -> String {
        if self.is_zero() {
            return "0".to_owned();
        }
        let mut copy = self.clone();
        let mut chunks = Vec::new();
        while !copy.is_zero() {
            chunks.push(copy.div_rem_small(1_000_000_000));
        }
        let mut out = String::new();
        if let Some(last) = chunks.pop() {
            out.push_str(&last.to_string());
        }
        for chunk in chunks.iter().rev() {
            out.push_str(&format!("{chunk:09}"));
        }
        out
    }
}

/// JavaScript `Number.prototype.toFixed(digits)`.
///
/// Takes the exact binary value, rounds to `digits` decimal places with ties going to a
/// larger magnitude, and only switches to exponential notation at magnitudes >= 1e21.
pub fn js_to_fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() {
        return value.to_string();
    }
    if value == 0.0 {
        return if digits == 0 {
            "0".to_owned()
        } else {
            format!("0.{}", "0".repeat(digits))
        };
    }
    let negative = value < 0.0;
    let magnitude = value.abs();
    if magnitude >= 1e21 {
        return js_number_to_string(value);
    }
    let bits = magnitude.to_bits();
    let exponent_bits = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & 0x000f_ffff_ffff_ffff;
    let (mantissa, exponent) = if exponent_bits == 0 {
        (fraction, 1 - 1023 - 52)
    } else {
        (fraction | (1u64 << 52), exponent_bits - 1023 - 52)
    };

    // Compute n = round_half_up(magnitude * 10^digits) exactly as an integer.
    let integer;
    if exponent >= 0 {
        let mut big = BigUint::from_u64(mantissa);
        big.shl_bits(exponent as usize);
        for _ in 0..digits {
            big.mul_small(10);
        }
        integer = big;
    } else {
        let denominator_power = -exponent;
        let mut numerator = BigUint::from_u64(mantissa);
        for _ in 0..digits {
            numerator.mul_small(5);
        }
        if digits >= denominator_power as usize {
            numerator.shl_bits(digits - denominator_power as usize);
            integer = numerator;
        } else {
            let shift = denominator_power as usize - digits;
            let mut quotient = numerator.shr_bits(shift);
            if numerator.bit(shift - 1) {
                quotient.add_one();
            }
            integer = quotient;
        }
    }

    let digits_text = integer.to_decimal();
    let body = if digits == 0 {
        digits_text
    } else if digits_text.len() <= digits {
        format!(
            "0.{}{}",
            "0".repeat(digits - digits_text.len()),
            digits_text
        )
    } else {
        let split = digits_text.len() - digits;
        format!("{}.{}", &digits_text[..split], &digits_text[split..])
    };
    if negative {
        format!("-{body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_like_javascript() {
        let cases = [
            (100.0, "100"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (-0.0, "0"),
            (1.5e-7, "1.5e-7"),
            (1e20, "100000000000000000000"),
            (23.27, "23.27"),
            (1.3924, "1.3924"),
            (115.35, "115.35"),
            (0.000005, "0.000005"),
            (5e-7, "5e-7"),
            (-123.456, "-123.456"),
        ];
        for (value, expected) in cases {
            assert_eq!(js_number_to_string(value), expected, "value {value}");
        }
    }

    #[test]
    fn rounds_like_javascript_math_round() {
        assert_eq!(js_round(0.5), 1.0);
        assert_eq!(js_round(-0.5), 0.0);
        assert!(js_round(-0.5).is_sign_negative());
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(1.4999999999999998), 1.0);
    }

    #[test]
    fn fixed_matches_javascript_to_fixed() {
        assert_eq!(js_to_fixed(4.0, 1), "4.0");
        assert_eq!(js_to_fixed(1.25, 1), "1.3");
        assert_eq!(js_to_fixed(1.35, 1), "1.4");
        assert_eq!(js_to_fixed(10.05, 1), "10.1");
        assert_eq!(js_to_fixed(0.0, 1), "0.0");
    }
}
