use super::{Error, Result, provider::OpenSslProvider};
use openssl::rand::rand_bytes;
use zeroize::Zeroizing;

#[test]
fn authenticates_before_releasing_any_plaintext() -> Result<()> {
    let provider = OpenSslProvider::new()?;
    let key = provider.generate_protection_key()?;
    let other = provider.generate_protection_key()?;
    let mut input = Zeroizing::new([0; 96]);
    rand_bytes(&mut input[..])?;
    let (context, message) = input.split_at(17);
    for bytes in [message, &[]] {
        let sealed = provider.seal(&key, context, bytes)?;
        let clear = provider.open(&key, context, &sealed)?;
        assert!(clear.as_ref() == bytes);
        assert!(provider.open(&other, context, &sealed).is_err());
        assert!(provider.open(&key, &context[1..], &sealed).is_err());
        assert!(provider.open(&key, &[], &sealed).is_err());
    }
    assert!(provider.seal(&key, &[], message).is_err());
    let mut sealed = provider.seal(&key, context, message)?;
    sealed.nonce[0] ^= 1;
    assert!(provider.open(&key, context, &sealed).is_err());
    sealed.nonce[0] ^= 1;
    sealed.tag[0] ^= 1;
    assert!(provider.open(&key, context, &sealed).is_err());
    sealed.tag[0] ^= 1;
    sealed.ciphertext[0] ^= 1;
    assert!(provider.open(&key, context, &sealed).is_err());
    Ok(())
}

#[test]
fn verification_has_its_own_key_and_binds_the_context_boundary() -> Result<()> {
    let provider = OpenSslProvider::new()?;
    let (signer, verifier) = provider.generate_signing_pair()?;
    let (_, wrong) = provider.generate_signing_pair()?;
    let mut input = Zeroizing::new([0; 96]);
    rand_bytes(&mut input[..])?;
    let (context, message) = input.split_at(17);
    let sig = provider.sign(&signer, context, message)?;
    assert!(provider.sign(&signer, &[], message).is_err());
    drop(signer);
    provider.verify(&verifier, context, message, &sig)?;
    assert_eq!(
        provider.verify(&wrong, context, message, &sig),
        Err(Error::Rejected)
    );
    assert_eq!(
        provider.verify(&verifier, context, &message[1..], &sig),
        Err(Error::Rejected)
    );
    assert_eq!(
        provider.verify(&verifier, &input[..18], &input[18..], &sig),
        Err(Error::Rejected)
    );
    assert!(provider.verify(&verifier, context, message, &[]).is_err());
    Ok(())
}

#[test]
fn digest_matches_a_separate_sm3_call() -> Result<()> {
    let provider = OpenSslProvider::new()?;
    let mut input = Zeroizing::new([0; 96]);
    rand_bytes(&mut input[..])?;
    let expected = openssl::hash::hash(openssl::hash::MessageDigest::sm3(), &input[..])?;
    assert!(provider.digest(&input[..])? == expected.as_ref());
    Ok(())
}
